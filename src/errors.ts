/** An error whose message is safe and useful to show the user as-is. */
export class UserError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'UserError';
  }
}

/** Raised by the access layer. Never caught and "worked around" by callers. */
export class PermissionError extends UserError {
  constructor(message: string) {
    super(message);
    this.name = 'PermissionError';
  }
}
