export type { AIProvider, GeneratedCreative, GenerateInput } from './types';
export { getProvider, registerProvider } from './registry';

// Polish-31.0.72 full-refactor: only OpenAI + Replicate survive as
// BYOK-style providers. Every other BYOK pipeline is gone — VidLab
// is the single platform-level key and runs the VidLab wan-4-preview
// UGC pipeline, OpenAI powers the Static-ad pipeline, and Replicate
// powers the ffmpeg/lipsync/audio-trim helpers.
export { ReplicateProvider } from './replicate';
export { OpenAIProvider } from './openai-provider';

// Polish-25.3 Commit 18b: OpenAI image-gen client (gpt-image-2).
export {
  submitOpenaiImageGeneration,
  estimateOpenaiImageCostUsd,
  isOpenaiTransientError,
  redactOpenaiApiKey,
  OpenaiRateLimitError,
  OpenaiContentPolicyError,
  OpenaiInsufficientFundsError,
  OpenaiInvalidImageError,
  OpenaiTransientError,
  OpenaiTimeoutError,
  classifyOpenaiErrorMessage,
  describeOpenaiError,
  type OpenaiErrorCategory,
  type OpenaiErrorClassification,
  OPENAI_IMAGE_DEFAULT_MODEL,
  OPENAI_IMAGE_MODELS,
  OPENAI_IMAGE_QUALITIES,
  OPENAI_IMAGE_SIZES,
  OPENAI_GPT_IMAGE_2_HIGH_USD_PER_IMAGE,
  OPENAI_GPT_IMAGE_2_MEDIUM_USD_PER_IMAGE,
  OPENAI_GPT_IMAGE_2_LOW_USD_PER_IMAGE,
  OPENAI_GPT_IMAGE_2_HIGH_RECT_USD_PER_IMAGE,
  OPENAI_GPT_IMAGE_2_MEDIUM_RECT_USD_PER_IMAGE,
  OPENAI_GPT_IMAGE_2_LOW_RECT_USD_PER_IMAGE,
  type OpenaiImageInput,
  type OpenaiImageResult,
  type OpenaiImageModel,
  type OpenaiImageQuality,
  type OpenaiImageSize,
} from './openai-image-client';

// Gemini vision + image-gen helpers (used by static-image + analyze-concept).
export {
  callGeminiVision,
  callGeminiImage,
  rateGeminiFaceSimilarity,
  parseFaceSimilarityScore,
  isGeminiInlineImageMimeSupported,
  resolveInlineImageMime,
  type MimeResolutionResult,
  verifyGeminiKey,
  uploadGeminiFile,
  pollGeminiFileReady,
  deleteGeminiFile,
  type GeminiVisionInput,
  type GeminiVisionResult,
  type GeminiImageInput,
  type GeminiImageResult,
  type GeminiFaceSimilarityInput,
  type GeminiFaceSimilarityResult,
  type UploadGeminiFileInput,
  type UploadGeminiFileResult,
  type PollGeminiFileInput,
  type PollGeminiFileResult,
  DEFAULT_NANO_BANANA_MODEL_ID,
  getNanoBananaModelId,
  classifyGeminiUploadError,
  describeGeminiUploadError,
  DEFAULT_GEMINI_VISION_MODEL,
  cloneCharacterReferenceImage,
  type CloneCharacterReferenceImageInput,
  type CloneCharacterReferenceImageResult,
} from './gemini-client';

export {
  callClaude,
  claudeRankAvatars,
  verifyClaudeKey,
  buildCinematicPromptFromScript,
  DEFAULT_CLAUDE_MODEL,
  CLAUDE_HAIKU_MODEL,
  type ClaudeMessagesInput,
  type ClaudeMessagesResult,
  type ClaudeRankAvatarsResult,
  type ClaudeEmptyResponseDiagnostics,
  type CompactAvatar,
  type BuildCinematicPromptInput,
  type BuildCinematicPromptResult,
} from './claude-client';

export {
  callProvider,
  type ProviderName as ProviderChokepointName,
  type CallProviderInput,
  type CallProviderResult,
} from './chokepoint';

// Polish-29.0.2 Commit 112: credit router — gates credit ledger
// around individual model calls.
export {
  withCreditReservation,
  defaultResultOk,
  type CreditRouterOutcome,
  type ResultOk,
  type WithCreditReservationOptions,
} from './credit-router';
export { InsufficientCreditsError } from '@mbb/db';

// Replicate helpers (ffmpeg concat / frame extract / audio trim / lipsync).
export {
  submitReplicateConcat,
  checkReplicateConcat,
  getVideoConcatModelId,
  isVideoConcatEnabled,
  type SubmitConcatInput,
  type SubmitConcatResult,
  type CheckConcatInput,
  type CheckConcatResult,
} from './replicate-concat';
export {
  submitReplicateFrameExtract,
  checkReplicateFrameExtract,
  getFrameExtractModelId,
  isFrameExtractEnabled,
  type SubmitFrameExtractInput,
  type SubmitFrameExtractResult,
  type CheckFrameExtractInput,
  type CheckFrameExtractResult,
} from './replicate-frame-extract';
export {
  submitAudioTrim,
  checkAudioTrim,
  getAudioTrimModelId,
  isAudioTrimEnabled,
  type SubmitAudioTrimInput,
  type SubmitAudioTrimResult,
  type CheckAudioTrimInput,
  type CheckAudioTrimResult,
} from './replicate-audio-trim';
export {
  submitLipsync,
  checkLipsync,
  getLipsyncModelId,
  isLipsyncEnabled,
  type SubmitLipsyncInput,
  type SubmitLipsyncResult,
  type CheckLipsyncInput,
  type CheckLipsyncResult,
} from './replicate-lipsync';

// Prompt loader — lazy-reads .md files from src/prompts/.
export {
  getUniversalUgcMasterPrompt,
  getForgeExample,
  getKling3DeconstructorSystem,
  getKling3OfficialGuide,
  getSora2DeconstructorSystem,
  getSora2OptimizerInstructions,
  getSora2Examples,
  getUgcIphoneRealismSkill,
  getNanoBananaJsonTemplate,
  getCharacterReplacePrompt,
  getPromptsBundleSize,
} from './prompt-loader';

// Polish-31 PIVOT: VidLab unified API client.
export {
  VIDLAB_BASE_URL,
  VIDLAB_MODELS,
  VIDLAB_SYSTEMS,
  submitVidlabGeneration,
  pollVidlabGeneration,
  waitForVidlabGeneration,
  downloadVidlabContent,
  uploadVidlabFile,
  quoteVidlabGeneration,
  getVidlabBalance,
  submitVidlabSystemRun,
  readVidlabSystemRun,
  approveVidlabSystemRun,
  runCreatorUgcPipeline,
  callVidlabChat,
  redactVidlabApiKey,
  VidlabClientError,
  type VidlabGeneration,
  type VidlabGenerationStatus,
  type VidlabOutput,
  type VidlabJobError,
  type VidlabErrorKind,
  type VidlabModelId,
  type VidlabSystemId,
  type VidlabSystemRun,
  type VidlabSystemRunStatus,
  type VidlabSystemRunMadeItem,
  type VidlabSystemRunOutput,
  type VidlabUpload,
  type VidlabQuote,
  type VidlabBalance,
  type VidlabChatMessage,
  type VidlabChatResponse,
  type SubmitVidlabGenerationInput,
  type SubmitVidlabGenerationResult,
  type PollVidlabGenerationInput,
  type WaitForVidlabGenerationInput,
  type WaitForVidlabGenerationResult,
  type UploadVidlabFileInput,
  type SubmitVidlabSystemRunInput,
  type CallVidlabChatInput,
} from './vidlab-client';
