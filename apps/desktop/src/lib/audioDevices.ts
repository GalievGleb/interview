const MIC_KEY = 'copilot-mic-device';

export function getSelectedMicId(): string {
  return localStorage.getItem(MIC_KEY) ?? '';
}

export function setSelectedMicId(deviceId: string): void {
  if (deviceId) localStorage.setItem(MIC_KEY, deviceId);
  else localStorage.removeItem(MIC_KEY);
}

export async function listMicrophones(): Promise<MediaDeviceInfo[]> {
  const devices = await navigator.mediaDevices.enumerateDevices();
  return devices.filter((d) => d.kind === 'audioinput');
}

/** Однократный запрос доступа к микрофону — нужен, чтобы появились названия устройств. */
export async function ensureMicPermission(): Promise<void> {
  const mediaPermissions = window.electronAPI?.mediaPermissions;
  if (window.electronAPI?.platform === 'darwin' && mediaPermissions) {
    let status = await mediaPermissions.getStatus();
    if (status.microphone !== 'granted') {
      const granted = status.microphone === 'not-determined'
        ? await mediaPermissions.requestMicrophone()
        : false;
      status = await mediaPermissions.getStatus();
      if (!granted && status.microphone !== 'granted') {
        await mediaPermissions.openSettings('microphone');
        throw new Error('Microphone permission not granted on macOS');
      }
    }
  }
  const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
  stream.getTracks().forEach((t) => t.stop());
}
