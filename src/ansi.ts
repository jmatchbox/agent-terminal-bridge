const OSC_SEQUENCE = /\u001B\][^\u0007]*(?:\u0007|\u001B\\)/gu;
const CSI_SEQUENCE = /(?:\u001B\[|\u009B)[0-?]*[ -/]*[@-~]/gu;
const TWO_CHARACTER_ESCAPE = /\u001B[ -/]*[0-~]/gu;

export function stripAnsi(value: string): string {
  return value
    .replace(OSC_SEQUENCE, "")
    .replace(CSI_SEQUENCE, "")
    .replace(TWO_CHARACTER_ESCAPE, "");
}
