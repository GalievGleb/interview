import { HttpException, Injectable } from '@nestjs/common';
import { RedisService } from '../redis/redis.service';
import { BillingPeriod, PLAN_PRICING, PlanId } from './yookassa.util';

export interface PromoPaymentSummary {
  paymentId: string;
  email: string;
  plan: PlanId;
  period: BillingPeriod;
  amountRub: number;
  paidAt: string;
}

export interface PromoRecord {
  code: string;
  discountPercent: number;
  note: string;
  active: boolean;
  createdAt: string;
  visits: number;
  checkouts: number;
  paidCount: number;
  revenueRub: number;
  lastPaidAt?: string;
  recentPayments: PromoPaymentSummary[];
}

export interface PromoValidation {
  valid: boolean;
  code: string;
  discountPercent: number;
  originalRub: number;
  finalRub: number;
  savedRub: number;
  note?: string;
}

const PROMO_INDEX_KEY = 'gw:promo:index';
const PROMO_CODE_RE = /^[A-Z0-9_-]{2,32}$/;

export function normalizePromoCode(raw: string | undefined | null): string {
  return String(raw ?? '')
    .trim()
    .toUpperCase();
}

export function applyDiscountRub(originalRub: number, discountPercent: number): number {
  const clamped = Math.min(90, Math.max(0, Math.round(discountPercent)));
  return Math.max(1, Math.round((originalRub * (100 - clamped)) / 100));
}

@Injectable()
export class PromoService {
  constructor(private readonly redis: RedisService) {}

  private dataKey(code: string): string {
    return `gw:promo:data:${code}`;
  }

  private countedKey(paymentId: string): string {
    return `gw:promo:counted:${paymentId}`;
  }

  async get(rawCode: string): Promise<PromoRecord | null> {
    const code = normalizePromoCode(rawCode);
    if (!code || !PROMO_CODE_RE.test(code)) return null;
    const raw = await this.redis.getClient().get(this.dataKey(code));
    if (!raw) return null;
    try {
      return JSON.parse(raw) as PromoRecord;
    } catch {
      return null;
    }
  }

  private async save(record: PromoRecord): Promise<void> {
    const client = this.redis.getClient();
    await client.set(this.dataKey(record.code), JSON.stringify(record));
    await client.sadd(PROMO_INDEX_KEY, record.code);
  }

  async create(input: {
    code: string;
    discountPercent?: number;
    note?: string;
  }): Promise<PromoRecord> {
    const code = normalizePromoCode(input.code);
    if (!PROMO_CODE_RE.test(code)) {
      throw new HttpException(
        {
          error: {
            message: 'Код должен содержать 2–32 символа: латиница, цифры, _ или -',
            code: 'invalid_promo_code',
          },
        },
        400,
      );
    }
    const existing = await this.get(code);
    if (existing) {
      throw new HttpException(
        { error: { message: `Промокод ${code} уже существует`, code: 'promo_exists' } },
        409,
      );
    }
    const rawDiscount = input.discountPercent ?? 10;
    if (!Number.isFinite(rawDiscount) || rawDiscount < 0 || rawDiscount > 90) {
      throw new HttpException(
        { error: { message: 'Скидка должна быть от 0 до 90%', code: 'invalid_discount' } },
        400,
      );
    }
    const record: PromoRecord = {
      code,
      discountPercent: Math.round(rawDiscount),
      note: String(input.note ?? '').trim().slice(0, 200),
      active: true,
      createdAt: new Date().toISOString(),
      visits: 0,
      checkouts: 0,
      paidCount: 0,
      revenueRub: 0,
      recentPayments: [],
    };
    await this.save(record);
    return record;
  }

  async setActive(rawCode: string, active: boolean): Promise<PromoRecord> {
    const record = await this.get(rawCode);
    if (!record) {
      throw new HttpException(
        { error: { message: 'Промокод не найден', code: 'promo_not_found' } },
        404,
      );
    }
    record.active = active;
    await this.save(record);
    return record;
  }

  async list(): Promise<PromoRecord[]> {
    const client = this.redis.getClient();
    const codes = await client.smembers(PROMO_INDEX_KEY);
    if (!codes.length) return [];
    const records = await Promise.all(codes.map((c) => this.get(c)));
    return records
      .filter((r): r is PromoRecord => r !== null)
      .sort((a, b) => {
        if (b.paidCount !== a.paidCount) return b.paidCount - a.paidCount;
        return b.createdAt.localeCompare(a.createdAt);
      });
  }

  async validateForPlan(
    rawCode: string,
    plan: PlanId,
    period: BillingPeriod,
  ): Promise<PromoValidation> {
    const pricing = PLAN_PRICING[plan]?.[period];
    if (!pricing) {
      throw new HttpException(
        { error: { message: 'Неизвестный тариф или период', code: 'bad_plan' } },
        400,
      );
    }
    const code = normalizePromoCode(rawCode);
    const record = await this.get(code);
    if (!record || !record.active) {
      return {
        valid: false,
        code,
        discountPercent: 0,
        originalRub: pricing.amountRub,
        finalRub: pricing.amountRub,
        savedRub: 0,
      };
    }
    const finalRub = applyDiscountRub(pricing.amountRub, record.discountPercent);
    return {
      valid: true,
      code: record.code,
      discountPercent: record.discountPercent,
      originalRub: pricing.amountRub,
      finalRub,
      savedRub: Math.max(0, pricing.amountRub - finalRub),
    };
  }

  async recordVisit(rawCode: string): Promise<boolean> {
    const record = await this.get(rawCode);
    if (!record || !record.active) return false;
    record.visits += 1;
    await this.save(record);
    return true;
  }

  async recordCheckout(rawCode: string): Promise<void> {
    const record = await this.get(rawCode);
    if (!record) return;
    record.checkouts += 1;
    await this.save(record);
  }

  async recordPaidPayment(rawCode: string, payment: PromoPaymentSummary): Promise<boolean> {
    const record = await this.get(rawCode);
    if (!record) return false;
    const claimed = await this.redis
      .getClient()
      .set(this.countedKey(payment.paymentId), '1', 'EX', 60 * 60 * 24 * 365, 'NX');
    if (claimed !== 'OK') return false;
    record.paidCount += 1;
    record.revenueRub += payment.amountRub;
    record.lastPaidAt = payment.paidAt;
    record.recentPayments = [payment, ...(record.recentPayments ?? [])].slice(0, 25);
    await this.save(record);
    return true;
  }
}
