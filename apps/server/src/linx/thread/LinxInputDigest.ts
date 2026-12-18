// @effect-diagnostics nodeBuiltinImport:off - input digests use node:crypto.
import * as NodeCrypto from "node:crypto";

import type {
  ChatAttachment,
  LinxMessageInputDigest,
  OrchestrationMessageContext,
} from "@t3tools/contracts";

import { canonicalExpertV2Json } from "../expert/ExpertV2Fingerprint.ts";

export interface LinxInputMessage {
  readonly text: string;
  readonly attachments?: ReadonlyArray<ChatAttachment> | undefined;
  readonly context?: OrchestrationMessageContext | undefined;
}

const sha256 = (value: string): string =>
  NodeCrypto.createHash("sha256").update(value).digest("hex");

const normalizedInput = (message: LinxInputMessage) => ({
  text: message.text,
  attachments: message.attachments ?? [],
  context: message.context ?? null,
});

/** Treat omitted and empty attachment lists as the same input across launches and retries. */
export const normalizeLinxInputMessage = (message: LinxInputMessage): LinxInputMessage => ({
  text: message.text,
  ...(message.attachments === undefined || message.attachments.length === 0
    ? {}
    : { attachments: message.attachments }),
  ...(message.context === undefined ? {} : { context: message.context }),
});

/** Canonical digest of the original user input, including attachments and Composer context. */
export const linxMessageInputDigest = (message: LinxInputMessage): LinxMessageInputDigest => {
  const normalized = normalizedInput(message);
  return {
    textSha256: sha256(normalized.text),
    attachmentsSha256: sha256(canonicalExpertV2Json(normalized.attachments)),
    contextSha256: sha256(canonicalExpertV2Json(normalized.context)),
    inputSha256: sha256(canonicalExpertV2Json(normalized)),
  };
};

/** Canonical JSON for persisted Suite member input, with absent optional fields omitted. */
export const serializeLinxInitialMessage = (message: LinxInputMessage): string =>
  canonicalExpertV2Json(normalizeLinxInputMessage(message));
