import { STATUS_CODES } from "node:http";

export const referencePattern = /^[A-Za-z][A-Za-z0-9_-]*(?:\.[A-Za-z][A-Za-z0-9_-]*)+$/;
export const invalidText = /[\p{Cc}\p{Cs}\p{Zl}\p{Zp}]/u;

export class PublicFailure extends Error {
  readonly status: number;
  readonly code: string;

  constructor(status: number, code: string, message: string) {
    if (!Number.isInteger(status) || status < 400 || status > 599
      || typeof code !== "string" || code.length > 96 || !referencePattern.test(code)
      || typeof message !== "string" || !message.trim() || message.length > 256 || invalidText.test(message)) {
      throw new TypeError("Invalid public HTTP error");
    }
    super(message);
    this.status = status;
    this.code = code;
    Object.freeze(this);
  }

  get body() {
    return { error: this.message, publicError: { code: this.code, message: this.message } };
  }
}

/** End an ordinary HTTP handler with explicitly approved, plain caller text. */
export function publicError(status: number, code: string, message: string): never {
  throw new PublicFailure(status, code, message);
}

export function standardFailure(status: number): Response {
  return new Response(STATUS_CODES[status] ?? "Request failed", { status });
}
