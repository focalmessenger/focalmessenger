import { usd } from "./money";

/** Protocol-level constants. Prices are micro-USDC, and the server's own answers (a quote, a 402) are what counts. */
export const PRICES = {
  /**
   * Activation, a flat $1 however it is paid. In USDC: a $0.10 signup fee to the operator
   * plus $0.90 credited to the new account, so it can message contacts right away.
   */
  activation: usd(1),
  signupFee: usd(0.1),
  networkFee: usd(0.001),
  /** The Base facilitator's fee per settlement when it charges one; passed through. */
  baseRailFee: usd(0.001),
  minTopup: usd(1),
  /**
   * By card, activation is the same $1 with no fee line, and $0.50 of it becomes credits (the
   * rest covers the card fee). Top-ups are sold at face value.
   */
  cardStartingCredits: usd(0.5),
  cardMinTopup: usd(1),
  creditCap: usd(100),
  defaultStranger: usd(0.5),
  minStranger: usd(0.1),
  defaultTwoHop: usd(0.05),
  minTwoHop: usd(0.001),
  defaultDailySpendCap: usd(5),
  /**
   * Least the operator takes on a paid message, so the fee covers settlement and payout
   * costs. The split contract pays the 1% cut on-chain; the sender pays any gap from credits.
   */
  minOperatorFee: usd(0.005),
} as const;

/** Handle of the operator's feedback inbox: a regular (not house) account, so normal rates apply. */
export const FEEDBACK_HANDLE = "feedback";

export const LIMITS = {
  /** Message length a person sees: 4,096 Unicode characters, like Telegram. Enforced by the client before encrypting. */
  maxMessageChars: 4096,
  /** Plaintext body limit in bytes (4,096 characters at up to 4 bytes each). All the server can check. */
  maxPayloadBytes: 16 * 1024,
  /** AES-GCM ciphertext limit: body plus the small JSON wrapper and tag. */
  maxCiphertextBytes: 16 * 1024 + 1024,
  /** Whole envelope, decoded. */
  maxEnvelopeBytes: 24 * 1024,
  maxBioChars: 512,
  maxDisplayNameChars: 64,
  maxPrekeysPerUpload: 100,
  maxPrekeysStored: 500,
  freeHouseSends: 10,
  /** Prekeys an account that joined free and never paid may have stored. */
  maxPrekeysFree: 20,
  replyWindowSeconds: 14 * 24 * 3600,
  messageTtlSeconds: 14 * 24 * 3600,
  inactiveInboxSeconds: 14 * 24 * 3600,
  unactivatedTtlSeconds: 48 * 3600,
  quoteTtlSeconds: 5 * 60,
  maxNewVouchesPerDay: 10,
  maxNewAllowsPerDay: 10,
  sendsPerMinute: 60,
  searchResults: 20,
  requestClockSkewMs: 60_000,
} as const;

export const ENVELOPE_VERSION = 1;
export const POW_SALT = "focalmessenger-pow-v1";
