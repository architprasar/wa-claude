import qrcode from 'qrcode-terminal';

export function renderQr(data: string): Promise<string> {
  return new Promise((resolve) => qrcode.generate(data, { small: true }, resolve));
}
