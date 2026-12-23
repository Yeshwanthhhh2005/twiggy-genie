export type ErrorCode =
  | 'BAD_REQUEST'
  | 'UNAUTHORIZED'
  | 'FORBIDDEN'
  | 'NOT_FOUND'
  | 'CONFLICT'
  | 'RATE_LIMITED'
  | 'ALLERGEN_CONFLICT'
  | 'DIET_CONFLICT'
  | 'BUDGET_EXCEEDED'
  | 'RESTAURANT_CLOSED'
  | 'OUT_OF_DELIVERY_AREA'
  | 'CART_DIFFERENT_RESTAURANT'
  | 'CART_EMPTY'
  | 'QUANTITY_LIMIT'
  | 'CONFIRMATION_REQUIRED'
  | 'CONFIRMATION_INVALID'
  | 'CONFIRMATION_EXPIRED'
  | 'CONFIRMATION_USED'
  | 'CART_CHANGED'
  | 'RECONFIRMATION_REQUIRED'
  | 'CANNOT_CANCEL'
  | 'GROUP_CLOSED';

const HTTP_STATUS: Record<ErrorCode, number> = {
  BAD_REQUEST: 400,
  UNAUTHORIZED: 401,
  FORBIDDEN: 403,
  NOT_FOUND: 404,
  CONFLICT: 409,
  RATE_LIMITED: 429,
  ALLERGEN_CONFLICT: 422,
  DIET_CONFLICT: 422,
  BUDGET_EXCEEDED: 422,
  RESTAURANT_CLOSED: 409,
  OUT_OF_DELIVERY_AREA: 422,
  CART_DIFFERENT_RESTAURANT: 409,
  CART_EMPTY: 409,
  QUANTITY_LIMIT: 422,
  CONFIRMATION_REQUIRED: 428,
  CONFIRMATION_INVALID: 422,
  CONFIRMATION_EXPIRED: 410,
  CONFIRMATION_USED: 409,
  CART_CHANGED: 409,
  RECONFIRMATION_REQUIRED: 428,
  CANNOT_CANCEL: 409,
  GROUP_CLOSED: 409,
};

/** An expected, user-facing failure (guardrail refusal, validation error...). */
export class DomainError extends Error {
  constructor(
    public readonly code: ErrorCode,
    message: string,
    public readonly hint?: string,
    public readonly details?: Record<string, unknown>,
  ) {
    super(message);
    this.name = 'DomainError';
  }

  get status(): number {
    return HTTP_STATUS[this.code];
  }

  toJSON() {
    return {
      error: {
        code: this.code,
        message: this.message,
        ...(this.hint ? { hint: this.hint } : {}),
        ...(this.details ? { details: this.details } : {}),
      },
    };
  }
}
