/**
 * HTTP-поверхность гейтвея.
 *
 * /v1/* — OpenAI-совместимые эндпоинты: десктопу достаточно сменить base_url и
 * подставить лицензионный ключ вместо API-ключа OpenRouter.
 * /gateway/issue — выпуск ключей (админ-секрет); сюда же будет ходить вебхук
 * оплаты, когда подключится ЮKassa.
 */
import {
  Body,
  Controller,
  Get,
  Headers,
  HttpCode,
  HttpException,
  Optional,
  Param,
  Post,
  Query,
  Req,
  Res,
  UnauthorizedException,
  UploadedFile,
  UseGuards,
  UseInterceptors,
} from '@nestjs/common';
import { FileInterceptor } from '@nestjs/platform-express';
import { Request, Response } from 'express';
import { IsBoolean, IsEmail, IsIn, IsInt, IsOptional, IsString, Max, Min } from 'class-validator';
import { GatewayService } from './gateway.service';
import { BillingService } from './billing.service';
import { PromoService } from './promo.service';
import { mintLicenseKey } from './license.util';
import { GatewaySttQuotaService } from './gateway-stt-quota.util';
import {
  ANSWER_UPLOAD_LIMITS,
  answerWavDurationSeconds,
  GatewaySttService,
  parseAnswerTranscriptionGuidance,
  resolveManagedSttCredentials,
  wavDurationSeconds,
} from './gateway-stt.service';
import {
  GatewaySttUploadGuard,
  LicensedSttUploadRequest,
} from './gateway-stt-upload.guard';
import { GatewayTtsService } from './gateway-tts.service';

class IssueDto {
  @IsEmail()
  email!: string;

  @IsOptional()
  @IsIn(['basic', 'max'])
  plan?: 'basic' | 'max';

  @IsOptional()
  @IsInt()
  @Min(1)
  days?: number;

  @IsOptional()
  @IsInt()
  @Min(1)
  tokensMonth?: number;
}

class TrialDto {
  @IsString()
  clientId!: string;
}

class CheckoutDto {
  @IsIn(['basic', 'max'])
  plan!: 'basic' | 'max';

  @IsIn(['monthly', 'yearly'])
  period!: 'monthly' | 'yearly';

  @IsEmail()
  email!: string;

  @IsOptional()
  @IsString()
  promoCode?: string;
}

class CreatePromoDto {
  @IsString()
  code!: string;

  @IsOptional()
  @IsInt()
  @Min(0)
  @Max(90)
  discountPercent?: number;

  @IsOptional()
  @IsString()
  note?: string;
}

class TogglePromoDto {
  @IsBoolean()
  active!: boolean;
}

class VisitPromoDto {
  @IsString()
  code!: string;
}

class DiagnosticReportDto {
  @IsString()
  content!: string;

  @IsOptional()
  @IsString()
  filename?: string;

  @IsOptional()
  @IsString()
  issue?: string;

  @IsOptional()
  @IsString()
  appVersion?: string;

  @IsOptional()
  @IsString()
  platform?: string;
}

@Controller()
export class GatewayController {
  constructor(
    private readonly gateway: GatewayService,
    private readonly billing: BillingService,
    private readonly stt: GatewaySttService,
    private readonly sttQuota: GatewaySttQuotaService,
    private readonly tts: GatewayTtsService,
    @Optional() private readonly promos?: PromoService,
  ) {}

  private requirePromos(): PromoService {
    if (!this.promos) {
      throw new HttpException(
        { error: { message: 'Promo service is unavailable', code: 'promo_unavailable' } },
        503,
      );
    }
    return this.promos;
  }

  @Get('health')
  async health() {
    return this.gateway.health(); // без авторизации — для аптайм-мониторинга
  }

  @Get('v1/models')
  async models(@Headers('authorization') auth: string | undefined) {
    this.gateway.authorize(auth); // каталог только по валидному ключу
    return this.gateway.models();
  }

  @Get('v1/usage')
  async usage(@Headers('authorization') auth: string | undefined) {
    const license = this.gateway.authorize(auth);
    return this.gateway.usageInfo(license);
  }

  @Post('gateway/tts/speech')
  @HttpCode(200)
  async synthesizeSpeech(
    @Headers('authorization') auth: string | undefined,
    @Body() body: { input?: string; language?: string },
    @Res() response: Response,
  ): Promise<void> {
    const license = this.gateway.authorize(auth);
    const audio = await this.tts.synthesize(
      license,
      body.input ?? '',
      body.language === 'en' ? 'en' : 'ru',
    );
    response.setHeader('Content-Type', 'audio/wav');
    response.setHeader('Cache-Control', 'private, max-age=86400');
    response.send(audio);
  }

  @Post('v1/chat/completions')
  async chatCompletions(
    @Headers('authorization') auth: string | undefined,
    @Headers('x-skillcue-workload') workload: string | undefined,
    @Headers('x-skillcue-screen-phase') screenPhase: string | undefined,
    @Body() body: Record<string, unknown>,
    @Res() res: Response,
  ) {
    const license = this.gateway.authorize(auth);
    // Клиент отключился → абортим апстрим (перестаём жечь токены OpenRouter).
    const ac = new AbortController();
    res.on('close', () => ac.abort());
    const upstream = await this.gateway.chatCompletions(license, body, ac.signal, {
      workload,
      phase: screenPhase,
    });

    if (!upstream.ok && !upstream.body) {
      res.status(upstream.status).json({
        error: { message: `Upstream error ${upstream.status}`, code: 'upstream_error' },
      });
      return;
    }

    if (!body.stream) {
      const data = (await upstream.json()) as {
        usage?: { total_tokens?: number };
        choices?: Array<{ message?: { content?: string } }>;
      };
      const tokens =
        data.usage?.total_tokens ??
        this.gateway.estimateTokens(body, data.choices?.[0]?.message?.content?.length ?? 0);
      await this.gateway.recordUsage(license.id, tokens);
      res.status(upstream.status).json(data);
      return;
    }

    // SSE-проброс: чанки уходят клиенту как есть; параллельно ищем usage-чанк
    // (stream_options.include_usage) для точного учёта, иначе оценка по символам.
    res.status(upstream.status);
    res.setHeader('Content-Type', 'text/event-stream');
    res.setHeader('Cache-Control', 'no-cache');
    res.setHeader('Connection', 'keep-alive');
    res.flushHeaders?.();

    let exactTokens: number | null = null;
    let completionChars = 0;
    let lineBuffer = '';
    const decoder = new TextDecoder();

    try {
      // @ts-expect-error — ReadableStream асинхронно итерируем в Node 18+.
      for await (const chunk of upstream.body) {
        const buf: Buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
        res.write(buf);
        lineBuffer += decoder.decode(buf, { stream: true });
        let nl: number;
        while ((nl = lineBuffer.indexOf('\n')) >= 0) {
          const line = lineBuffer.slice(0, nl).trim();
          lineBuffer = lineBuffer.slice(nl + 1);
          if (!line.startsWith('data:')) continue;
          const payload = line.slice(5).trim();
          if (!payload || payload === '[DONE]') continue;
          try {
            const parsed = JSON.parse(payload) as {
              usage?: { total_tokens?: number };
              choices?: Array<{ delta?: { content?: string } }>;
            };
            completionChars += parsed.choices?.[0]?.delta?.content?.length ?? 0;
            if (parsed.usage?.total_tokens) exactTokens = parsed.usage.total_tokens;
          } catch {
            /* неполный JSON в чанке — просто пробрасываем дальше */
          }
        }
      }
    } catch {
      // Обрыв клиента (AbortError) или сбой апстрима — расход за уже полученное
      // спишется в finally; повторно ошибку не бросаем, res закрывается ниже.
    } finally {
      const tokens = exactTokens ?? this.gateway.estimateTokens(body, completionChars);
      await this.gateway.recordUsage(license.id, tokens).catch(() => undefined);
      if (!res.writableEnded) res.end();
    }
  }

  private requireAdmin(adminSecret: string | undefined): void {
    const expected = process.env.GATEWAY_ADMIN_SECRET ?? '';
    if (!expected || adminSecret !== expected) {
      throw new UnauthorizedException({
        error: { message: 'Bad admin secret', code: 'unauthorized' },
      });
    }
  }

  @Get('gateway/stats')
  async stats(@Headers('x-admin-secret') adminSecret: string | undefined) {
    this.requireAdmin(adminSecret);
    return this.gateway.usageStats();
  }

  @Post('gateway/trial')
  async trial(@Body() dto: TrialDto, @Req() req: Request) {
    // За egress-прокси/nginx реальный адрес — в X-Forwarded-For (первый хоп).
    const fwd = (req.headers['x-forwarded-for'] as string | undefined)?.split(',')[0]?.trim();
    const ip = fwd || req.socket?.remoteAddress || 'unknown';
    return this.gateway.issueTrial(dto.clientId, ip);
  }

  @Post('gateway/stt/transcribe')
  @HttpCode(200)
  async transcribe(
    @Headers('authorization') auth: string | undefined,
    @Query('language') language: string | undefined,
    @Req() req: Request,
  ) {
    const license = this.gateway.authorize(auth);

    const audio = Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0);
    if (audio.length < 44) {
      throw new HttpException(
        { error: { message: 'Valid WAV audio is required', code: 'invalid_audio' } },
        400,
      );
    }

    // This endpoint receives every completed live utterance. The old
    // `assertCanStart` call applied the "new WebSocket sessions" limiter to
    // each phrase, so mic + system audio quickly hit 10 requests/minute and
    // produced a wall of 429 errors. Reserve the actual audio duration
    // atomically instead; that enforces the monthly plan without throttling a
    // healthy live conversation.
    const seconds = Math.max(1, Math.ceil(wavDurationSeconds(audio)));
    await this.sttQuota.reserveUsage(license, seconds);

    const { apiKey, baseURL } = resolveManagedSttCredentials();
    if (!apiKey) {
      await this.sttQuota.releaseUsage(license.id, seconds);
      throw new HttpException(
        {
          error: {
            message: 'Speech recognition is temporarily unavailable',
            code: 'gateway_unconfigured',
          },
        },
        503,
      );
    }

    let result: { text: string; model: string };
    try {
      result = await this.stt.transcribe(apiKey, baseURL, audio, language || 'ru');
    } catch (error) {
      await this.sttQuota.releaseUsage(license.id, seconds);
      const upstreamStatus = Number((error as { status?: unknown })?.status ?? 0);
      throw new HttpException(
        {
          error: {
            message: 'Speech recognition is temporarily unavailable',
            code: upstreamStatus === 401 || upstreamStatus === 403 ? 'stt_upstream_auth' : 'stt_upstream_error',
          },
        },
        503,
      );
    }
    return result;
  }

  @Post('gateway/stt/answer')
  @HttpCode(200)
  @UseGuards(GatewaySttUploadGuard)
  @UseInterceptors(FileInterceptor('file', { limits: ANSWER_UPLOAD_LIMITS }))
  async transcribeAnswer(
    @Req() req: LicensedSttUploadRequest,
    @UploadedFile() file: { buffer: Buffer; size: number } | undefined,
    @Body('prompt') prompt: string | undefined,
    @Body('keywords') keywords: string | undefined,
    @Body('languages') languages: string | undefined,
  ) {
    const license = req.skillcueSttLicense;
    if (!license) throw new UnauthorizedException();

    const audio = file?.buffer;
    const durationSeconds = audio ? answerWavDurationSeconds(audio) : 0;
    if (!audio || durationSeconds <= 0) {
      throw new HttpException(
        { error: { message: 'Valid WAV audio is required', code: 'invalid_audio' } },
        400,
      );
    }
    const guidance = parseAnswerTranscriptionGuidance(prompt, keywords, languages);
    const { apiKey, baseURL } = resolveManagedSttCredentials();
    if (!apiKey) {
      throw new HttpException(
        {
          error: {
            message: 'Answer transcription is temporarily unavailable',
            code: 'gateway_unconfigured',
          },
        },
        503,
      );
    }

    const seconds = Math.max(1, Math.ceil(durationSeconds));
    await this.sttQuota.reserveUsage(license, seconds);
    try {
      return await this.stt.transcribeAnswer(apiKey, baseURL, audio, guidance);
    } catch (error) {
      await this.sttQuota.releaseUsage(license.id, seconds);
      const upstreamStatus = Number((error as { status?: unknown })?.status ?? 0);
      throw new HttpException(
        {
          error: {
            message: 'Answer transcription is temporarily unavailable',
            code: upstreamStatus === 401 || upstreamStatus === 403 ? 'stt_upstream_auth' : 'stt_upstream_error',
          },
        },
        503,
      );
    }
  }

  @Post('gateway/issue')
  async issue(
    @Headers('x-admin-secret') adminSecret: string | undefined,
    @Body() dto: IssueDto,
  ) {
    this.requireAdmin(adminSecret);
    const privateKeyHex = process.env.LICENSE_PRIVATE_KEY_HEX ?? '';
    if (!privateKeyHex) {
      throw new HttpException(
        { error: { message: 'LICENSE_PRIVATE_KEY_HEX is not set', code: 'gateway_unconfigured' } },
        503,
      );
    }
    const key = mintLicenseKey(
      { email: dto.email, plan: dto.plan, days: dto.days, tokensMonth: dto.tokensMonth },
      privateKeyHex,
    );
    return { key, email: dto.email, plan: dto.plan ?? 'max' };
  }

  // ---- Промокоды и реферальные ссылки --------------------------------------

  /** Проверка промокода на pay.html (возвращает скидку и итоговую цену). */
  @Get('gateway/promo/validate')
  async validatePromo(
    @Query('code') code: string,
    @Query('plan') plan: string,
    @Query('period') period: string,
  ) {
    const safePlan = plan === 'basic' ? 'basic' : 'max';
    const safePeriod = period === 'yearly' ? 'yearly' : 'monthly';
    return this.requirePromos().validateForPlan(code, safePlan, safePeriod);
  }

  /** Учёт перехода по реферальной ссылке (?ref=CODE). */
  @Post('gateway/promo/visit')
  @HttpCode(200)
  async visitPromo(@Body() dto: VisitPromoDto) {
    const counted = await this.requirePromos().recordVisit(dto.code);
    return { ok: true, counted };
  }

  /** Список всех промокодов со статистикой (для Telegram-бота админа). */
  @Get('gateway/admin/promos')
  async listPromos(@Headers('x-admin-secret') adminSecret: string | undefined) {
    this.requireAdmin(adminSecret);
    return { promos: await this.requirePromos().list() };
  }

  /** Создать новый промокод (по умолчанию скидка 10%). */
  @Post('gateway/admin/promos')
  async createPromo(
    @Headers('x-admin-secret') adminSecret: string | undefined,
    @Body() dto: CreatePromoDto,
  ) {
    this.requireAdmin(adminSecret);
    return this.requirePromos().create(dto);
  }

  /** Подробная статистика по конкретному промокоду. */
  @Get('gateway/admin/promos/:code')
  async getPromo(
    @Headers('x-admin-secret') adminSecret: string | undefined,
    @Param('code') code: string,
  ) {
    this.requireAdmin(adminSecret);
    const promo = await this.requirePromos().get(code);
    if (!promo) {
      throw new HttpException(
        { error: { message: 'Промокод не найден', code: 'promo_not_found' } },
        404,
      );
    }
    return promo;
  }

  /** Включить или выключить промокод. */
  @Post('gateway/admin/promos/:code/toggle')
  @HttpCode(200)
  async togglePromo(
    @Headers('x-admin-secret') adminSecret: string | undefined,
    @Param('code') code: string,
    @Body() dto: TogglePromoDto,
  ) {
    this.requireAdmin(adminSecret);
    return this.requirePromos().setActive(code, dto.active);
  }

  // ---- Оплата ЮKassa --------------------------------------------------------

  /** Создать платёж и вернуть ссылку на оплату (редирект на ЮKassa). */
  @Post('gateway/checkout')
  async checkout(@Body() dto: CheckoutDto) {
    return this.billing.createCheckout(dto.plan, dto.period, dto.email, dto.promoCode);
  }

  /** Вебхук ЮKassa. Всегда отвечаем 200, чтобы не ловить бесконечные ретраи. */
  @Post('gateway/yookassa/webhook')
  async yookassaWebhook(@Body() body: Record<string, unknown>) {
    await this.billing.handleWebhook(body);
    return { ok: true };
  }

  /** Опрос страницей успеха: как только оплата подтверждена — вернём ключ. */
  @Get('gateway/checkout/status')
  async checkoutStatus(@Query('payment') paymentId: string) {
    return this.billing.status(paymentId);
  }

  /** Отправка диагностического отчёта разработчику в 1 клик. */
  @Post('gateway/diagnostics/report')
  @HttpCode(200)
  async submitDiagnosticReport(
    @Headers('authorization') auth: string | undefined,
    @Body() dto: DiagnosticReportDto,
  ) {
    const license = this.gateway.authorize(auth);
    return this.gateway.submitDiagnosticReport(license, dto);
  }
}
