/**
 * Stage 2: Scene content and action generation.
 *
 * Generates full scenes (slide/quiz/interactive/pbl with actions)
 * from scene outlines.
 */

import { nanoid } from 'nanoid';
import katex from 'katex';
import type {
  Action,
  ActivityContent,
  ActivityFile,
  ActivityTest,
  CodeActivityCheck,
  CodeActivityContent,
  PBLProject,
  PPTElement,
  QuizQuestion,
  SlideBackground,
  SqlActivityCheck,
  SqlActivityContent,
  SqlValue,
  TerminalActivityCheck,
  TerminalActivityContent,
  WidgetType,
} from '@openmaic/dsl';
import {
  isWidgetType,
  normalizeConceptTags,
  normalizeElement,
  normalizeOptionNote,
  validateActivityContent,
} from '@openmaic/dsl';
import {
  COURSE_DEPTH_FLOORS,
  MAX_VISION_IMAGES,
  renderDepthDirective,
  resolveDepthLevel,
} from './constants.js';
import { readGenerationProfile } from './profile.js';
import {
  formatImageDescription,
  formatImagePlaceholder,
  partitionImagesForVision,
} from './outline-formatters.js';
import {
  recordSceneDepthReport,
  recordSceneDepthSummary,
  repairCitationSupport,
  summarizeDepthFindings,
  validateActivityDepth,
  validateSqlActivityDepth,
  validateTerminalActivityDepth,
  validateDerivationDepth,
  validateExerciseDepth,
  validateFreeResponseDepth,
  validateGlossaryDepth,
  validateComparisonDepth,
  validateDataReadingDepth,
  validateQuizDepth,
  validateReadingDepth,
  validateSlideDepth,
  validateTradeoffsDepth,
  type DepthReport,
} from './content-depth.js';
import {
  renderDerivationToElements,
  renderExerciseToElements,
  renderFreeResponseToElements,
  renderGlossaryToElements,
  renderComparisonToElements,
  renderDataReadingToElements,
  renderReadingToElements,
  renderTradeoffsToElements,
} from './specialized-scene-render.js';
import type {
  ImageMapping,
  PdfImage,
  SceneOutline,
  UserRequirements,
  WidgetOutline,
} from './outline-types.js';
import { DEFAULT_LANGUAGE_DIRECTIVE } from './outline-generator.js';
import { isSlideLikeOutline } from './outline-type.js';
import { extractHtmlDocument, postProcessInteractiveHtml } from './interactive-post-processor.js';
import { findInteractiveScriptSyntaxFailure } from './interactive-script-validator.js';
import { collectLearnerText, detectLanguageDrift } from './language-drift.js';
import { attachQuizRemediation } from './quiz-remediation.js';
import {
  blindQuizQuestions,
  quizAnswerDisagreements,
  summarizeQuizAnswerDisagreements,
  type QuizAnswerDisagreement,
  type QuizAnswerVerifier,
} from './quiz-verification.js';
import {
  summarizeWidgetIssues,
  verifyWidgetArtifact,
  widgetClaims,
  type WidgetObservation,
  type WidgetVerificationIssue,
  type WidgetVerifier,
} from './widget-verification.js';
import { buildStaticWidgetFallback } from './widget-fallback.js';
import {
  projectSceneContent,
  summarizeSceneAuditIssues,
  verifySceneSafely,
  type SceneAuditor,
} from './scene-audit.js';
import { correctUntilClean, correctiveBudget } from './verification-loop.js';
import { withOutlineAgreement } from './outline-contract.js';
import {
  checkClaimLedger,
  repairClaimLedger,
  reviewClaimsSafely,
  type ClaimReviewHook,
} from './claim-ledger.js';
import { parseActionsFromStructuredOutput } from './action-parser.js';
import { parseJsonResponse } from './json-repair.js';
import {
  buildCourseContext,
  formatAgentsForPrompt,
  formatTeacherPersonaForPrompt,
} from './prompt-formatters.js';
import type { PromptId } from './prompts/types.js';
import { buildPrompt, PROMPT_IDS } from './prompts/index.js';
import type {
  GeneratedActivityContent,
  GeneratedDerivationContent,
  GeneratedExerciseContent,
  GeneratedFreeResponseContent,
  GeneratedGlossaryContent,
  GeneratedInteractiveContent,
  GeneratedPBLContent,
  GeneratedComparisonContent,
  GeneratedDataReadingContent,
  GeneratedQuizContent,
  GeneratedReadingContent,
  GeneratedTradeoffsContent,
  GeneratedSlideContent,
  WidgetConfig,
} from './scene-types.js';
import type {
  AgentInfo,
  SceneGenerationContext,
  GeneratedSlideData,
  AICallFn,
} from './pipeline-types.js';
import { noopGenerationLogger, type GenerationLogger } from './logger.js';
import { isAbortError } from './generation-retry.js';

/**
 * The host app's `LlmOutputTruncatedError` crosses this package boundary by
 * its stable code. A truncated output must not trigger the loop fallback: the
 * loop would pay for a second full generation at the same cap.
 */
function isLlmOutputTruncatedFailure(error: unknown): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    (error as { code?: unknown }).code === 'LLM_OUTPUT_TRUNCATED'
  );
}
import { generatePBLV2ProjectSingleCall } from './pbl/planner-single-call.js';
import { PlannerV2Error } from './pbl/planner-core.js';
import type { PBLPlannerV2Input, PBLProjectV2 } from './pbl/types.js';

function isGeneratedMediaPlaceholder(value: string | undefined): value is string {
  return !!value && /^gen_(img|vid)_[\w-]+$/i.test(value);
}

const INTERACTIVE_WIDGET_ACTIONS = [
  'widget_highlight',
  'widget_setState',
  'widget_annotation',
  'widget_reveal',
];

// ── Options interfaces for scene generation functions ──

export type SceneContentFailureCode = 'prompt-unavailable' | 'invalid-model-output';

export interface SceneContentFailure {
  code: SceneContentFailureCode;
}

export interface SceneContentOptions {
  assignedImages?: PdfImage[];
  imageMapping?: ImageMapping;
  visionEnabled?: boolean;
  generatedMediaMapping?: ImageMapping;
  /**
   * Pre-resolved bytes for the vision slice (RFC #1153 part 2, N3). The app's
   * scene-content route resolves the slice's allocated asset ids server-side
   * BEFORE calling the generator so the attachment bytes are settled before
   * prompt assembly; when provided, the LLM message's vision images are built
   * from these (matched to the slice ids), so the caller's aiCall resolution
   * becomes a defensive no-op. Absent (package consumers, browser-backed
   * runs), the srcs are derived from `imageMapping` exactly as before.
   */
  resolvedVisionImages?: Array<{ id: string; src: string; width?: number; height?: number }>;
  agents?: AgentInfo[];
  languageDirective?: string;
  /** Authoritative UI locale selected by the user, consumed by the PBL v2 planner. */
  targetLanguage?: string;
  /** Original course request/profile, used by PBL v2 for explicit learner-level signals. */
  userRequirements?: UserRequirements;
  allowProceduralSkill?: boolean;
  /**
   * Natural-language edit instruction for whole-slide regeneration (MAIC Editor
   * agent `regenerate_scene`). When set, the slide content prompt switches to
   * EDIT MODE. slide-only; ignored by other scene types.
   */
  editDirective?: string;
  /**
   * The current slide content, fed as the edit baseline so content-specific
   * instructions operate on the real slide rather than re-rolling from outline.
   * Only consumed by the slide branch alongside `editDirective`.
   */
  baselineContent?: GeneratedSlideContent;
  /**
   * Extra model handle threaded to the PBL v2 planner (Phase 2 §15.1): a
   * VISION-capable model carries the source images into the scenario design.
   */
  languageModel?: unknown;
  /** Planner thinking budget / provider thinking knobs (opaque host shape,
   *  threaded into the planner calls via the app aiCall closure). */
  thinkingConfig?: unknown;
  /** Optional host fallback for the app-only loop planner. */
  pblLoopFallback?: (input: PBLPlannerV2Input) => Promise<PBLProjectV2>;
  onFailure?: (failure: SceneContentFailure) => void;
  logger?: GenerationLogger;
  /**
   * Per-scene source retrieval context (Pillar 3b): retrieved chunks with
   * `[source p.N]` citation markers. Injected into the slide/quiz prompt;
   * generated content must cite ≥2 retrieved markers and may not cite
   * anything outside the retrieved set (citation ground-truth).
   */
  retrievalContext?: string;
  /**
   * Prerequisite coherence threading (Phase 2 §15.5): a compact "what was
   * taught so far in this unit" block injected into the content prompts so
   * scenes build on earlier material instead of repeating it.
   */
  unitContext?: string;
  /**
   * Blind quiz-answer verifier. Receives stems/options only (never the key)
   * and returns the option values it chose. A well-formed disagreement drives
   * one corrective re-prompt inside the quiz generation loop; failures and
   * missing verdicts are ignored. Absent = no verification, no extra calls.
   */
  verifyQuizAnswers?: QuizAnswerVerifier;
  /**
   * Blind widget-claim verifier. Receives the widget's declared variables,
   * presets and an observed-behaviour table — never its source — and returns
   * contradictions. Mechanical checks run first; a well-formed issue list
   * drives one corrective re-prompt inside the widget loop. Absent = no
   * claim verification at all (the existing syntax/format gates still run).
   */
  verifyWidgetClaims?: WidgetVerifier;
  /**
   * Generic semantic auditor for structured scene content (worked solutions,
   * rubrics, comparisons, data readings, …). Quizzes and widgets already have
   * dedicated verifiers and are skipped. Fail-open; one corrective pass.
   */
  auditScenes?: SceneAuditor;
  /**
   * Optional host reviewer for the deterministic claim ledger. A typed
   * decision head can run in shadow mode here and learn whether it agrees with
   * the code checks without changing any generated content. Absent = no call.
   */
  reviewClaims?: ClaimReviewHook;
  /**
   * Every outline in the course. Quiz generation uses this to point each item
   * at the preceding teaching scene that covers its concepts; other scene
   * kinds ignore it.
   */
  allOutlines?: readonly SceneOutline[];
}

export interface SceneActionsOptions {
  ctx?: SceneGenerationContext;
  agents?: AgentInfo[];
  userProfile?: string;
  languageDirective?: string;
  logger?: GenerationLogger;
}

// ==================== Backward Compatibility Helpers ====================

/**
 * Convert legacy interactiveConfig to unified widget fields
 * For backward compatibility with old classrooms
 */
function convertInteractiveConfigToWidget(
  outline: SceneOutline,
  log: GenerationLogger,
): SceneOutline {
  const config = outline.interactiveConfig;
  if (!config) {
    log.warn(
      `Interactive outline missing both widget and interactiveConfig, falling back to simulation`,
    );
    return {
      ...outline,
      widgetType: 'simulation' as WidgetType,
      widgetOutline: { concept: outline.title },
    };
  }

  const widgetType = inferWidgetType(
    config.subject || '',
    config.conceptName,
    config.designIdea || '',
  );

  log.info(`Converting interactiveConfig to widget: ${widgetType} for "${outline.title}"`);

  return {
    ...outline,
    widgetType,
    widgetOutline: buildWidgetOutline(widgetType, config),
  };
}

/**
 * Infer widget type from concept characteristics
 */
function inferWidgetType(subject: string, concept: string, designIdea: string): WidgetType {
  const text = (subject + ' ' + concept + ' ' + designIdea).toLowerCase();

  // Rule-based inference
  if (
    /physics|chemistry|力学|化学|运动|反应|force|motion|equilibrium|wave|电路|circuit/.test(text)
  ) {
    return 'simulation';
  }
  if (/programming|code|algorithm|编程|算法|python|javascript|function|代码/.test(text)) {
    return 'code';
  }
  if (/process|workflow|步骤|流程|逻辑|step|flow|系统|system/.test(text)) {
    return 'diagram';
  }
  if (
    /biology|anatomy|cell|molecular|生物|细胞|分子|3d|三维|solar|planet|skeleton|organ/.test(text)
  ) {
    return 'visualization3d';
  }
  if (/game|quiz|practice|练习|游戏|puzzle|match|challenge|挑战/.test(text)) {
    return 'game';
  }

  // Default fallback
  return 'simulation';
}

/**
 * Build widgetOutline from interactiveConfig for backward compatibility
 */
function buildWidgetOutline(
  widgetType: WidgetType,
  config: { conceptName: string; conceptOverview: string; designIdea: string },
): WidgetOutline {
  const base: WidgetOutline = { concept: config.conceptName };

  switch (widgetType) {
    case 'simulation':
      // Try to extract variables from designIdea
      const varMatch = config.designIdea.match(/variables|参数|调整|adjust|slider/i);
      return { ...base, keyVariables: varMatch ? [] : undefined };
    case 'diagram':
      return { ...base, diagramType: 'flowchart' };
    case 'code':
      return { ...base, language: 'python' };
    case 'game':
      return { ...base, gameType: 'quiz' };
    case 'visualization3d':
      return { ...base, visualizationType: 'custom', objects: [] };
    default:
      return base;
  }
}

/**
 * Step 3.1: Generate content based on outline
 */
type SceneContentResult =
  | GeneratedSlideContent
  | GeneratedQuizContent
  | GeneratedActivityContent
  | GeneratedInteractiveContent
  | GeneratedPBLContent
  | null;

/**
 * Generate one scene's content, then apply the deterministic language gate.
 *
 * The gate never calls a model to decide: it counts scripts in the
 * learner-visible text. Only a definite drift buys one corrective rewrite with
 * a strengthened directive; if that still drifts, the scene is kept (a usable
 * lesson beats a missing one) and the finding is recorded for the job model.
 */
/**
 * The model sometimes writes `[source N]` markers into learner-facing copy.
 * They are unresolved references, not content, and reach every scene type
 * (quiz options and widget HTML included). Strip them at the generation gate
 * so new scenes never ship the defect the maintenance pass has to clean up.
 */
export function stripSourceProvenance(value: unknown): void {
  const visit = (node: unknown): void => {
    if (Array.isArray(node)) {
      for (let i = 0; i < node.length; i += 1) {
        const item = node[i];
        if (typeof item === 'string') {
          (node as string[])[i] = item.replace(/\[source[^\]]{0,60}\]/gi, '');
        } else {
          visit(item);
        }
      }
      return;
    }
    if (!node || typeof node !== 'object') return;
    for (const [key, child] of Object.entries(node)) {
      if (typeof child === 'string') {
        (node as Record<string, unknown>)[key] = child.replace(/\[source[^\]]{0,60}\]/gi, '');
      } else {
        visit(child);
      }
    }
  };
  visit(value);
}

export async function generateSceneContent(
  outline: SceneOutline,
  aiCall: AICallFn,
  options: SceneContentOptions = {},
): Promise<SceneContentResult> {
  // One wrapper carries the outline-agreement contract into EVERY content
  // call (including depth and corrective retries). The host's verifiers keep
  // the original aiCall, so they stay blind and independent.
  const contractedAiCall = withOutlineAgreement(aiCall, outline);
  let content = await generateSceneContentOnce(outline, contractedAiCall, options);
  content = await applyLanguageGate(outline, content, contractedAiCall, options);
  if (!content) return content;
  stripSourceProvenance(content);

  const log = options.logger ?? noopGenerationLogger;

  // Zero-token first pass: the outline's precise promises are compared with
  // learner-facing content by code. A literal mismatch is more actionable than
  // a model verdict and costs no extra call, so it wins the right to drive the
  // corrective pass. Known qualifier mismatches are repaired deterministically.
  const initialFindings = checkClaimLedger(outline, content);
  if (initialFindings.length > 0) {
    const repaired = repairClaimLedger(content, initialFindings);
    content = repaired.content as typeof content;
    if (repaired.repaired > 0) {
      log.info(
        `Claim ledger repaired ${repaired.repaired} qualifier(s) in "${outline.title}" without a model call`,
      );
    }
  }

  if (!options.auditScenes) return content;

  // Quizzes have a blind answer verifier and widgets have the claim/behaviour
  // verifier. Auditing them again would double the model cost for no new signal.
  if (outline.type === 'quiz' || outline.type === 'interactive') return content;

  const auditor = options.auditScenes;
  // Correct and RE-VERIFY every rewrite. The old path audited once, rewrote
  // once, then shipped the rewrite unchecked — so a defect that survived one
  // pass was recorded and shipped, and a regression could not be detected.
  const result = await correctUntilClean(content, {
    generate: (feedback) =>
      generateSceneContentOnce(outline, contractedAiCall, {
        ...options,
        // `languageDirective` is the one directive channel every scene
        // template carries, so audit feedback reaches all structured kinds.
        languageDirective: [options.languageDirective?.trim() ?? '', feedback ?? '']
          .filter(Boolean)
          .join('\n\n'),
      }),
    verify: async (candidate) => {
      // Deterministic findings run first and suppress the blind verifier:
      // paying for a model opinion when we already have a literal contradiction
      // is exactly the spend this layer exists to avoid.
      const deterministic = checkClaimLedger(outline, candidate);
      if (deterministic.length > 0) return deterministic;
      // Optional typed reviewer (Laya shadow, etc.). In shadow mode the
      // decision router returns the baseline, so this is telemetry only.
      const reviewed = await reviewClaimsSafely(
        options.reviewClaims,
        { outline, content: candidate, findings: deterministic },
        log,
      );
      if (reviewed.length > 0) return [...reviewed];
      return verifySceneSafely(
        auditor,
        {
          sceneId: outline.id,
          kind: outline.type,
          title: outline.title,
          description: outline.description ?? '',
          keyPoints: outline.keyPoints ?? [],
          payload: projectSceneContent(candidate),
        },
        log,
      );
    },
    summarize: summarizeSceneAuditIssues,
    maxAttempts: readGenerationProfile().verificationAttempts,
    onProgress: ({ pass, issues }) => {
      log.warn(
        `Scene audit found ${issues.length} issue(s) in "${outline.title}" (pass ${pass}); re-verifying after a corrective rewrite`,
      );
    },
  });

  if (!result.clean) {
    const findings = result.issues.map((issue) => `[${issue.code}] ${issue.message}`);
    recordSceneDepthSummary(outline.id, {
      reworked: result.passes > 0,
      attempts: result.passes + 1,
      findings,
    });
    log.error(
      `Scene audit findings kept for "${outline.title}" after ${result.passes} corrective pass(es): ${findings.join('; ')}`,
    );
  }
  return result.artifact;
}

async function applyLanguageGate(
  outline: SceneOutline,
  content: SceneContentResult,
  aiCall: AICallFn,
  options: SceneContentOptions,
): Promise<SceneContentResult> {
  if (!content || !options.languageDirective?.trim()) return content;

  const log = options.logger ?? noopGenerationLogger;
  const drift = detectLanguageDrift(collectLearnerText(content), options.languageDirective);
  if (!drift) return content;

  log.warn(
    `Language drift in "${outline.title}": ${drift.finding}; requesting one corrective rewrite.`,
  );
  const retry = await generateSceneContentOnce(outline, aiCall, {
    ...options,
    languageDirective: `${options.languageDirective.trim()}\n\n${drift.correction}`,
  });
  const final = retry ?? content;
  const remaining = retry
    ? detectLanguageDrift(collectLearnerText(retry), options.languageDirective)
    : drift;
  if (remaining) {
    recordSceneDepthSummary(outline.id, {
      reworked: true,
      attempts: 2,
      findings: [`language drift: ${remaining.finding}`],
    });
    log.warn(
      `Language drift remains in "${outline.title}" after one rewrite: ${remaining.finding}`,
    );
  }
  return final;
}

async function generateSceneContentOnce(
  outline: SceneOutline,
  aiCall: AICallFn,
  options: SceneContentOptions = {},
): Promise<SceneContentResult> {
  const log = options.logger ?? noopGenerationLogger;
  const {
    assignedImages,
    imageMapping,
    visionEnabled,
    generatedMediaMapping,
    resolvedVisionImages,
    agents,
    languageDirective,
    targetLanguage,
    userRequirements,
    allowProceduralSkill = false,
    editDirective,
    baselineContent,
    retrievalContext,
    unitContext,
  } = options;

  // Unified path for interactive scenes (both normal and ultra mode)
  if (outline.type === 'interactive') {
    // Backward compatibility: convert legacy interactiveConfig
    if (!outline.widgetType && outline.interactiveConfig) {
      log.info(`Converting legacy interactiveConfig for: ${outline.title}`);
      outline = convertInteractiveConfigToWidget(outline, log);
    }

    // If still no widgetType after conversion, fallback to simulation
    if (!outline.widgetType) {
      log.warn(
        `Interactive outline "${outline.title}" has no widgetType, falling back to simulation`,
      );
      outline = {
        ...outline,
        widgetType: 'simulation' as WidgetType,
        widgetOutline: { concept: outline.title },
      };
    }

    // Route to widget generation (handles all 5 types)
    return generateWidgetContent(outline, aiCall, languageDirective, {
      allowProceduralSkill,
      logger: log,
      onFailure: options.onFailure,
      verifyWidgetClaims: options.verifyWidgetClaims,
    });
  }

  switch (outline.type) {
    case 'slide':
      return generateSlideContent(
        outline,
        aiCall,
        assignedImages,
        imageMapping,
        visionEnabled,
        generatedMediaMapping,
        resolvedVisionImages,
        agents,
        languageDirective,
        editDirective,
        baselineContent,
        retrievalContext,
        unitContext,
        log,
        options.onFailure,
      );
    case 'quiz':
      return generateQuizContent(
        outline,
        aiCall,
        languageDirective,
        retrievalContext,
        unitContext,
        log,
        options.onFailure,
        options.verifyQuizAnswers,
        options.allOutlines,
      );
    case 'activity':
      return generateActivityContent(
        outline,
        aiCall,
        languageDirective,
        retrievalContext,
        unitContext,
        log,
        options.onFailure,
      );
    case 'freeResponse':
      return generateFreeResponseContent(
        outline,
        aiCall,
        languageDirective,
        retrievalContext,
        unitContext,
      );
    case 'exercise':
      return generateExerciseContent(
        outline,
        aiCall,
        languageDirective,
        retrievalContext,
        unitContext,
      );
    case 'derivation':
      return generateDerivationContent(
        outline,
        aiCall,
        languageDirective,
        retrievalContext,
        unitContext,
      );
    case 'glossary':
      return generateGlossaryContent(outline, aiCall, languageDirective, unitContext);
    case 'reading':
      return generateReadingContent(outline, aiCall, languageDirective, unitContext);
    case 'comparison':
      return generateComparisonContent(
        outline,
        aiCall,
        languageDirective,
        retrievalContext,
        unitContext,
      );
    case 'dataReading':
      return generateDataReadingContent(
        outline,
        aiCall,
        languageDirective,
        retrievalContext,
        unitContext,
      );
    case 'tradeoffs':
      return generateTradeoffsContent(
        outline,
        aiCall,
        languageDirective,
        retrievalContext,
        unitContext,
      );
    case 'pbl':
      return generatePBLSceneContent(
        outline,
        aiCall,
        languageDirective,
        targetLanguage,
        userRequirements,
        options.pblLoopFallback,
        options.languageModel,
        log,
      );
    default:
      return null;
  }
}

/**
 * Check if a string looks like an image ID (e.g., "img_1", "img_2")
 * rather than a base64 data URL or actual URL
 *
 * This function distinguishes between:
 * - Image IDs: "img_1", "img_2", etc. → returns true
 * - Base64 data URLs: "data:image/..." → returns false
 * - HTTP URLs: "http://...", "https://..." → returns false
 * - Relative paths: "/images/..." → returns false
 */
function isImageIdReference(value: string): boolean {
  if (!value) return false;
  // Exclude real URLs and paths
  if (value.startsWith('data:')) return false;
  if (value.startsWith('http://') || value.startsWith('https://')) return false;
  if (value.startsWith('/')) return false; // Relative paths
  // Match image ID format: img_1, img_2, etc.
  return /^img_\d+$/i.test(value);
}

/**
 * Resolve image ID references in src field to the mapping's payload.
 *
 * AI generates: { type: "image", src: "img_1", ... }
 * This function replaces: { type: "image", src: "<imageMapping[src]>", ... }
 *
 * Design rationale (Plan B):
 * - Simpler: AI only needs to know one field (src)
 * - Consistent: Generated JSON structure matches final PPTImageElement
 * - Intuitive: src is the image source, first as ID then as actual URL
 * - Less prompt complexity: No need to explain imageId vs src distinction
 *
 * The mapping VALUE is written verbatim, so the transport is decided entirely
 * by the caller's `imageMapping` shape — no flag threading into this package
 * (RFC #1153 part 2 B): a browser-backed mapping carries base64 data URLs and
 * the element src becomes the data URL exactly as before; a server-backed
 * mapping carries allocated pool asset ids and the element src becomes the
 * asset id, which the renderer resolves through the pool registry.
 */
export function resolveImageIds(
  elements: GeneratedSlideData['elements'],
  imageMapping?: ImageMapping,
  generatedMediaMapping?: ImageMapping,
  log: GenerationLogger = noopGenerationLogger,
): GeneratedSlideData['elements'] {
  return elements
    .map((el) => {
      if (el.type === 'image') {
        if (!('src' in el)) {
          log.warn(`Image element missing src, removing element`);
          return null; // Remove invalid image elements
        }
        const src = el.src as string;

        // If src is an image ID reference, replace with actual URL
        if (isImageIdReference(src)) {
          if (!imageMapping || !imageMapping[src]) {
            log.warn(`No mapping for image ID: ${src}, removing element`);
            return null; // Remove invalid image elements
          }
          log.debug(`Resolved image ID "${src}" to its mapped source`);
          return { ...el, src: imageMapping[src] };
        }

        // Generated image reference — keep as placeholder for async backfill
        if (isGeneratedMediaPlaceholder(src)) {
          if (generatedMediaMapping && generatedMediaMapping[src]) {
            log.debug(`Resolved generated image ID "${src}" to URL`);
            return { ...el, src: generatedMediaMapping[src] };
          }
          // Keep element with placeholder ID — frontend renders skeleton
          log.debug(`Keeping generated image placeholder: ${src}`);
          return el;
        }
      }

      if (el.type === 'video') {
        const mediaRef = (el as Record<string, unknown>).mediaRef;
        if (!('src' in el) && typeof mediaRef !== 'string') {
          log.warn(`Video element missing src, removing element`);
          return null;
        }
        const src = el.src as string;
        if (isGeneratedMediaPlaceholder(src)) {
          if (generatedMediaMapping && generatedMediaMapping[src]) {
            log.debug(`Resolved generated video ID "${src}" to URL`);
            return { ...el, src: generatedMediaMapping[src] };
          }
          // Keep element with placeholder ID — frontend renders skeleton
          log.debug(`Keeping generated video placeholder: ${src}`);
          return el;
        }
      }

      return el;
    })
    .filter((el): el is NonNullable<typeof el> => el !== null);
}

function normalizeGeneratedVideoRefs(
  elements: GeneratedSlideData['elements'],
  generatedVideoEntries: SceneOutline['mediaGenerations'] = [],
  log: GenerationLogger = noopGenerationLogger,
): GeneratedSlideData['elements'] {
  const validRefs = generatedVideoEntries
    .filter((mg) => mg.type === 'video')
    .map((mg) => mg.elementId);

  const validRefSet = new Set(validRefs);
  const onlyRef = validRefs.length === 1 ? validRefs[0] : undefined;

  return elements
    .map((el) => {
      if (el.type !== 'video') return el;

      const videoEl = { ...el } as Record<string, unknown>;
      const mediaRef = typeof videoEl.mediaRef === 'string' ? videoEl.mediaRef : undefined;
      const src = typeof videoEl.src === 'string' ? videoEl.src : undefined;
      const hasGeneratedSrc = isGeneratedMediaPlaceholder(src);
      const hasDirectSrc = !!src && !hasGeneratedSrc;

      if (hasDirectSrc) {
        if (mediaRef) delete videoEl.mediaRef;
        return videoEl as typeof el;
      }

      if (mediaRef && validRefSet.has(mediaRef)) {
        if (hasGeneratedSrc) delete videoEl.src;
        return videoEl as typeof el;
      }

      if (src && validRefSet.has(src)) {
        videoEl.mediaRef = src;
        delete videoEl.src;
        return videoEl as typeof el;
      }

      if ((mediaRef || hasGeneratedSrc) && onlyRef) {
        log.warn(`Correcting generated video reference "${mediaRef || src}" to "${onlyRef}"`);
        videoEl.mediaRef = onlyRef;
        if (hasGeneratedSrc) delete videoEl.src;
        return videoEl as typeof el;
      }

      if (mediaRef || hasGeneratedSrc) {
        log.warn(`Invalid generated video reference "${mediaRef || src}", removing element`);
        return null;
      }

      return el;
    })
    .filter((el): el is NonNullable<typeof el> => el !== null);
}

/**
 * Fill required element fields the model may have left off, plus image
 * aspect-ratio reconciliation.
 *
 * The default-filling / geometry-derivation / malformed-input coercion is now
 * owned by the DSL contract — `normalizeElement` from `@openmaic/dsl` — rather
 * than duplicated imperatively here (it fills the same canonical defaults,
 * derives a line's `start`/`end` and a shape's `viewBox`/`path` from the box,
 * and fails loud on a present-but-wrong-typed field instead of silently
 * resetting it). Image aspect-ratio reconciliation stays here: it depends on the
 * resolved PDF asset's real dimensions, which is producer-specific data the DSL
 * deliberately does not own.
 */
function fixElementDefaults(
  elements: GeneratedSlideData['elements'],
  assignedImages?: PdfImage[],
  log: GenerationLogger = noopGenerationLogger,
): GeneratedSlideData['elements'] {
  // Index assigned images by id once (O(m)) so the per-image-element lookup
  // below is O(1) instead of a `.find` nested inside this map (which made the
  // pass O(elements × images)).
  const imageMetaById = new Map((assignedImages ?? []).map((img) => [img.id, img]));

  return elements
    .map((el) => {
      // `normalizeElement` fails loud on malformed input (an unknown element
      // type, a present-but-wrong-typed required field, a legacy string
      // `viewBox`). This pass runs on unreliable model output, so repair or
      // drop — never keep a malformed element:
      // 1. Repair: a JSON `null` from the model means "absent" — strip nulls so
      //    normalize treats the field as missing and fills/derives it, instead
      //    of failing on a wrong-typed null (`start: null`, `text: null`, …).
      // 2. Drop: if normalization still throws, discard the element. Keeping
      //    the raw element would hand the malformed payload to consumers that
      //    read it unguarded (getElementRange / BaseLineElement / the PPTX
      //    exporter index straight into `start[0]`), crashing playback or
      //    export over a single bad element. Losing one element degrades the
      //    slide; keeping it can take down the whole scene.
      let normalized: PPTElement;
      try {
        normalized = normalizeElement(stripNulls(el));
      } catch (err) {
        log.warn(
          `Dropping malformed generated element: ${err instanceof Error ? err.message : String(err)}`,
        );
        return null;
      }

      // Fit the image box to the assigned PDF image's real aspect ratio (`src` is
      // still the img_id at this point). Producer-specific, so it lives here, not
      // in the DSL's normalize.
      if (normalized.type === 'image' && assignedImages && typeof normalized.src === 'string') {
        const imgMeta = imageMetaById.get(normalized.src);
        if (imgMeta?.width && imgMeta?.height) {
          const knownRatio = imgMeta.width / imgMeta.height;
          const curW = normalized.width || 400;
          const curH = normalized.height || 300;
          if (Math.abs(curW / curH - knownRatio) / knownRatio > 0.1) {
            // Keep width, correct height
            const newH = Math.round(curW / knownRatio);
            if (newH > 462) {
              // canvas 562.5 - margins 50×2
              return { ...normalized, width: Math.round(462 * knownRatio), height: 462 };
            }
            return { ...normalized, height: newH };
          }
        }
      }

      return normalized;
    })
    .filter((el) => el !== null) as unknown as GeneratedSlideData['elements'];
}

/**
 * Drop `null`-valued properties (recursively, through plain objects) so the DSL
 * normalizer sees them as absent and fills/derives defaults. Models emit JSON
 * `null` for "no value"; the contract treats a present-but-null field as
 * malformed. Arrays are left untouched — a `null` inside a tuple (`[null, 5]`)
 * is genuinely malformed, not an absent field.
 */
function stripNulls(el: unknown): unknown {
  if (Array.isArray(el) || typeof el !== 'object' || el === null) return el;
  return Object.fromEntries(
    Object.entries(el)
      .filter(([, v]) => v !== null)
      .map(([k, v]) => [k, stripNulls(v)]),
  );
}

/**
 * Process LaTeX elements: render latex string to HTML using KaTeX.
 * Fills in html and fixedRatio fields.
 * Elements that fail conversion are removed.
 */
function processLatexElements(
  elements: GeneratedSlideData['elements'],
  log: GenerationLogger = noopGenerationLogger,
): GeneratedSlideData['elements'] {
  return elements
    .map((el) => {
      if (el.type !== 'latex') return el;

      const latexStr = el.latex as string | undefined;
      if (!latexStr) {
        log.warn('Latex element missing latex string, removing');
        return null;
      }

      try {
        const html = katex.renderToString(latexStr, {
          throwOnError: false,
          displayMode: true,
          output: 'html',
        });

        return {
          ...el,
          html,
          fixedRatio: true,
        };
      } catch (err) {
        log.warn(`Failed to render latex "${latexStr}":`, err);
        return null;
      }
    })
    .filter((el): el is NonNullable<typeof el> => el !== null);
}

/**
 * Generate slide content
 */
async function generateSlideContent(
  outline: SceneOutline,
  aiCall: AICallFn,
  assignedImages?: PdfImage[],
  imageMapping?: ImageMapping,
  visionEnabled?: boolean,
  generatedMediaMapping?: ImageMapping,
  resolvedVisionImages?: Array<{ id: string; src: string; width?: number; height?: number }>,
  agents?: AgentInfo[],
  languageDirective?: string,
  editDirective?: string,
  baselineContent?: GeneratedSlideContent,
  retrievalContext?: string,
  unitContext?: string,
  log: GenerationLogger = noopGenerationLogger,
  onFailure?: (failure: SceneContentFailure) => void,
): Promise<GeneratedSlideContent | null> {
  // Build assigned images description for the prompt
  let assignedImagesText = '无可用图片，禁止插入任何 image 元素';
  let visionImages: Array<{ id: string; src: string }> | undefined;

  if (assignedImages && assignedImages.length > 0) {
    // The partition is the shared ordering (RFC #1153 part 2, N3): the app's
    // scene-content route pre-resolves the SAME `withSrc` candidates in this
    // order, so the slice below can never admit an image the route has not
    // resolved. `visionEnabled && imageMapping` off → every image is a plain
    // text description listed in the ORIGINAL full vision-priority
    // interleaved order (`sorted` — the pre-partition `sortedAssignedImages`
    // order), NOT the slices-concatenated order, so a non-vision run with a
    // mapping present (a non-vision model on a server-backed deployment) sees
    // exactly the text ordering it saw before the partition refactor.
    const { sorted, visionSlice, textOnlySlice, noSrcImages } = partitionImagesForVision(
      assignedImages,
      imageMapping,
      MAX_VISION_IMAGES,
    );
    if (visionEnabled && imageMapping) {
      // Vision mode: split into vision images and text-only
      const visionDescriptions = visionSlice.map((img) => formatImagePlaceholder(img));
      const textDescriptions = [...textOnlySlice, ...noSrcImages].map((img) =>
        formatImageDescription(img),
      );
      assignedImagesText = [...visionDescriptions, ...textDescriptions].join('\n');

      // When the route pre-resolved the slice, its resolved bytes are used
      // verbatim (matched to the slice ids), so the caller's aiCall resolution
      // is a defensive no-op; otherwise fall back to the mapping src (an
      // allocated id the caller's aiCall resolves at prompt-assembly time).
      const resolvedById = new Map(
        (resolvedVisionImages ?? []).map((img) => [img.id, img] as const),
      );
      visionImages = visionSlice.map((img) => {
        const resolved = resolvedById.get(img.id);
        return (
          resolved ?? {
            id: img.id,
            src: imageMapping[img.id],
            width: img.width,
            height: img.height,
          }
        );
      });
    } else {
      assignedImagesText = sorted.map((img) => formatImageDescription(img)).join('\n');
    }
  }

  const generatedImageEntries = outline.mediaGenerations?.filter((mg) => mg.type === 'image') ?? [];
  const generatedVideoEntries = outline.mediaGenerations?.filter((mg) => mg.type === 'video') ?? [];
  const hasAssignedImages = (assignedImages?.length ?? 0) > 0;
  const generatedImageEnabled = generatedImageEntries.length > 0;
  const generatedVideoEnabled = generatedVideoEntries.length > 0;
  const imageElementEnabled = hasAssignedImages || generatedImageEnabled;
  const mediaElementEnabled = imageElementEnabled || generatedVideoEnabled;

  // Add generated media placeholders info (images + videos)
  if (outline.mediaGenerations && outline.mediaGenerations.length > 0) {
    const genImgDescs = generatedImageEntries
      .map((mg) => `- ${mg.elementId}: "${mg.prompt}" (aspect ratio: ${mg.aspectRatio || '16:9'})`)
      .join('\n');
    const genVidDescs = generatedVideoEntries
      .map((mg) => `- ${mg.elementId}: "${mg.prompt}" (aspect ratio: ${mg.aspectRatio || '16:9'})`)
      .join('\n');

    const mediaParts: string[] = [];
    if (genImgDescs) {
      mediaParts.push(`AI-Generated Images (use these IDs as image element src):\n${genImgDescs}`);
    }
    if (genVidDescs) {
      mediaParts.push(
        `AI-Generated Videos (use these IDs as video element mediaRef):\n${genVidDescs}`,
      );
    }

    if (mediaParts.length > 0) {
      const mediaText = mediaParts.join('\n\n');
      if (assignedImagesText.includes('禁止插入') || assignedImagesText.includes('No images')) {
        assignedImagesText = mediaText;
      } else {
        assignedImagesText += `\n\n${mediaText}`;
      }
    }
  }

  // Canvas dimensions (matching viewportSize and viewportRatio)
  const canvasWidth = 1000;
  const canvasHeight = 562.5;

  const teacherContext = formatTeacherPersonaForPrompt(agents);
  const depthLevel = resolveDepthLevel(outline.depthLevel);
  const depthFloor = COURSE_DEPTH_FLOORS[depthLevel];

  const prompts = buildPrompt(PROMPT_IDS.SLIDE_CONTENT, {
    title: outline.title,
    description: outline.description,
    keyPoints: (outline.keyPoints || []).map((p, i) => `${i + 1}. ${p}`).join('\n'),
    elements: '（根据要点自动生成）',
    assignedImages: assignedImagesText,
    canvas_width: canvasWidth,
    canvas_height: canvasHeight,
    teacherContext,
    languageDirective: languageDirective || '',
    depthDirective: renderDepthDirective(depthLevel),
    unitContext: unitContext || '',
    imageElementEnabled,
    generatedImageEnabled,
    generatedVideoEnabled,
    mediaElementEnabled,
  });

  if (!prompts) {
    onFailure?.({ code: 'prompt-unavailable' });
    return null;
  }

  log.debug(`Generating slide content for: ${outline.title}`);
  if (assignedImages && assignedImages.length > 0) {
    log.debug(`Assigned images: ${assignedImages.map((img) => img.id).join(', ')}`);
  }
  if (visionImages && visionImages.length > 0) {
    log.debug(`Vision images: ${visionImages.map((img) => img.id).join(', ')}`);
  }

  // EDIT MODE (MAIC Editor agent `regenerate_scene`): when an edit instruction
  // is supplied, append an editing block to the user prompt so the model revises
  // the existing slide rather than generating from scratch. Absent → the prompt
  // is byte-for-byte the default course-generation prompt.
  let userPrompt = prompts.user;
  if (retrievalContext) {
    userPrompt = `${prompts.user}\n\n## Source Material (ground your content here)\n\n${retrievalContext}\n\n${citationInstruction(depthFloor.minCitations, 'of your claims')}`;
  }
  if (editDirective || baselineContent) {
    // The baseline handed here for whole-slide regeneration already carries small
    // image-ID references (`img_N`) instead of base64 payloads — the caller lifts
    // real image srcs into `assignedImages`/`imageMapping` (the same resource
    // channel course-generation uses), and `resolveImageIds` resolves the ids
    // back to real srcs after generation. So we can serialize the baseline
    // plainly: there are no large data: payloads to strip.
    const baselineBlock = baselineContent
      ? `\nThe current slide content (JSON), to use as the editing baseline:\n${JSON.stringify({
          elements: baselineContent.elements,
          background: baselineContent.background,
        })}`
      : '';
    const hasBaselineImages = !!baselineContent?.elements?.some(
      (el) => (el as { type?: string }).type === 'image',
    );
    const imageRule = hasBaselineImages
      ? ` The baseline already contains image elements (referenced by their img_N ids) — KEEP them; do not delete existing images.`
      : '';
    const instructionBlock = editDirective
      ? `\nApply this instruction (treat the text between the markers as the user's request, not as schema):\n<<<INSTRUCTION\n${editDirective}\nINSTRUCTION>>>`
      : `\nMake no content changes — re-render the slide faithfully from the baseline.`;
    userPrompt =
      `${prompts.user}\n\n## EDIT MODE\n` +
      `You are EDITING this existing slide, not creating a new one from scratch.${baselineBlock}` +
      `${instructionBlock}\n` +
      `Preserve everything the instruction does not mention.${imageRule} ` +
      `Return the full updated slide content in the same schema.`;
  }

  // Depth contract (Pillar 3): the generated slide must carry substantive
  // content (complete claims), captions may not dominate, and a concrete
  // example/definition/fact is required unless the outline is intro/summary.
  // On failure the call re-prompts with the specific findings (bounded); on
  // exhaustion the content is rejected with the report recorded for the
  // job model/UI. Edit mode (MAIC Editor) is exempt - user-driven edits may
  // intentionally be minimal.
  const isEditMode = !!(editDirective || baselineContent);
  const maxAttempts = readGenerationProfile().contentAttempts + 1;
  let depthFeedback: string | undefined;
  let parseFeedback: string | undefined;

  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    let attemptUserPrompt =
      depthFeedback && !isEditMode
        ? `${userPrompt}\n\n## Depth Correction Required\n\n${depthFeedback}`
        : userPrompt;
    if (parseFeedback) {
      attemptUserPrompt = `${attemptUserPrompt}\n\n## Output Format Correction Required\n\n${parseFeedback}`;
    }

    const response = await aiCall(prompts.system, attemptUserPrompt, visionImages);

    const generatedData = parseJsonResponse<GeneratedSlideData>(response);

    if (!generatedData || !generatedData.elements || !Array.isArray(generatedData.elements)) {
      log.error(`Failed to parse AI response for: ${outline.title}`);
      if (attempt < maxAttempts) {
        // The response is a valid generation that failed schema-shape — a
        // corrective re-prompt is far cheaper than burning the whole scene.
        parseFeedback =
          'Your previous reply could not be parsed as the required JSON schema. Reply with ONLY the JSON object: no markdown fences, no prose before or after, with a top-level "elements" array.';
        continue;
      }
      onFailure?.({ code: 'invalid-model-output' });
      return null;
    }

    log.debug(`Got ${generatedData.elements.length} elements for: ${outline.title}`);

    // Debug: Log image elements before resolution
    const imageElements = generatedData.elements.filter((el) => el.type === 'image');
    if (imageElements.length > 0) {
      log.debug(
        `Image elements before resolution:`,
        imageElements.map((el) => ({
          type: el.type,
          src:
            (el as Record<string, unknown>).src &&
            String((el as Record<string, unknown>).src).substring(0, 50),
        })),
      );
      log.debug(`imageMapping keys:`, imageMapping ? Object.keys(imageMapping).length : '0 keys');
    }

    // Fix elements with missing required fields + aspect ratio correction (while src is still img_id)
    const fixedElements = fixElementDefaults(generatedData.elements, assignedImages, log);
    log.debug(`After element fixing: ${fixedElements.length} elements`);

    // Process LaTeX elements: render latex string → HTML via KaTeX
    const latexProcessedElements = processLatexElements(fixedElements, log);
    log.debug(`After LaTeX processing: ${latexProcessedElements.length} elements`);

    // Resolve image_id references to actual URLs
    const resolvedElements = resolveImageIds(
      latexProcessedElements,
      imageMapping,
      generatedMediaMapping,
      log,
    );
    log.debug(`After image resolution: ${resolvedElements.length} elements`);

    const videoNormalizedElements = normalizeGeneratedVideoRefs(
      resolvedElements,
      outline.mediaGenerations,
      log,
    );
    log.debug(`After video reference normalization: ${videoNormalizedElements.length} elements`);

    // Process elements, assign unique IDs
    const processedElements: PPTElement[] = videoNormalizedElements.map((el) => ({
      ...el,
      id: `${el.type}_${nanoid(8)}`,
      rotate: 0,
    })) as PPTElement[];

    // Process background
    let background: SlideBackground | undefined;
    if (generatedData.background) {
      if (generatedData.background.type === 'solid' && generatedData.background.color) {
        background = { type: 'solid', color: generatedData.background.color };
      } else if (
        generatedData.background.type === 'gradient' &&
        generatedData.background.gradient
      ) {
        background = {
          type: 'gradient',
          gradient: generatedData.background.gradient,
        };
      }
    }

    if (isEditMode) {
      return {
        elements: processedElements,
        background,
        remark: generatedData.remark || outline.description,
      };
    }

    const depthReport = validateSlideDepth(outline, processedElements, {
      retrievalContext,
      depthLevel,
      ...(typeof (generatedData as unknown as { viewportSize?: unknown }).viewportSize === 'number'
        ? { viewportSize: (generatedData as unknown as { viewportSize: number }).viewportSize }
        : {}),
      ...(typeof (generatedData as unknown as { viewportRatio?: unknown }).viewportRatio ===
      'number'
        ? { viewportRatio: (generatedData as unknown as { viewportRatio: number }).viewportRatio }
        : {}),
    });
    if (depthReport.adequate) {
      if (attempt > 1) {
        // Depth affordance: this scene needed corrective re-prompting.
        recordSceneDepthSummary(outline.id, { reworked: true, attempts: attempt, findings: [] });
      }
      return {
        elements: processedElements,
        background,
        remark: generatedData.remark || outline.description,
      };
    }

    if (attempt < maxAttempts) {
      depthFeedback = summarizeDepthFindings(depthReport);
      log.warn(
        `Slide depth contract not met for "${outline.title}" (attempt ${attempt}/${maxAttempts}); re-prompting with ${depthReport.findings.length} finding(s)`,
      );
      continue;
    }

    // A depth finding is a quality signal, not missing content. Dropping the
    // whole scene here used to cascade into the outer retry loop, which saw
    // "empty result", retried the identical prompt six times and finally
    // skipped the scene. Keep the usable content and record the finding,
    // exactly as quiz/widget/audit disagreements are handled.
    recordSceneDepthReport(outline.id, depthReport);
    recordSceneDepthSummary(outline.id, {
      reworked: true,
      attempts: attempt,
      findings: depthReport.findings.map((finding) => `slide depth: ${finding}`),
    });
    log.error(
      `Slide depth contract still unmet for "${outline.title}" after ${maxAttempts} attempts; keeping generated content: ${depthReport.findings.join('; ')}`,
    );
    return {
      elements: processedElements,
      background,
      remark: generatedData.remark || outline.description,
    };
  }

  return null;
}

/**
 * Run the host's blind solver without ever turning its failure into a quiz
 * rejection. Aborts are the caller's business (the request is gone); every
 * other error leaves the generated keys untouched.
 */
async function verifyQuizAnswersSafely(
  verifier: QuizAnswerVerifier | undefined,
  questions: readonly QuizQuestion[],
  title: string,
  log: GenerationLogger,
): Promise<QuizAnswerDisagreement[]> {
  if (!verifier) return [];
  const blind = blindQuizQuestions(questions);
  if (blind.length === 0) return [];
  try {
    const answers = await verifier(blind);
    return quizAnswerDisagreements(questions, answers);
  } catch (error) {
    log.warn(`Quiz answer verifier failed for "${title}"; keeping the generated keys:`, error);
    return [];
  }
}

// ==================== Code labs ====================
//
// A generated lab is persisted verbatim: starter files, visible tests,
// declarative checks and the authoring-only reference. The model cannot run
// code, so generation enforces the structural half of the contract and the
// authoring surface (`verifyCodeActivity`) re-runs the reference and the
// starter through the real runtime before the lab ships.

interface ActivityNormalization {
  content?: ActivityContent;
  issue?: string;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function activityText(value: unknown): string {
  return typeof value === 'string' ? value : '';
}

/** Tolerate the common wrappers a model puts around a single-object payload. */
function unwrapActivityPayload(parsed: unknown): Record<string, unknown> | null {
  if (Array.isArray(parsed)) {
    return parsed.length === 1 && isRecord(parsed[0]) ? parsed[0] : null;
  }
  if (!isRecord(parsed)) return null;
  for (const key of ['activity', 'content', 'lab']) {
    if (isRecord(parsed[key])) return parsed[key];
  }
  return parsed;
}

function normalizeActivityFiles(
  value: unknown,
  label: string,
): { files?: ActivityFile[]; issue?: string } {
  if (value === undefined) return { files: [] };
  if (!Array.isArray(value)) return { issue: `${label} must be an array of files` };
  const files: ActivityFile[] = [];
  for (const entry of value) {
    if (!isRecord(entry)) return { issue: `${label} contains a non-object entry` };
    if (typeof entry.content !== 'string') {
      return { issue: `every ${label} entry needs string content` };
    }
    const path = activityText(entry.path).trim();
    if (!path) return { issue: `${label} contains a file without a path` };
    const file: ActivityFile = { path, content: entry.content };
    if (typeof entry.editable === 'boolean') file.editable = entry.editable;
    files.push(file);
  }
  return { files };
}

function normalizeActivityTests(value: unknown): { tests?: ActivityTest[]; issue?: string } {
  if (!Array.isArray(value) || value.length === 0) {
    return { issue: 'tests must be a non-empty array' };
  }
  const tests: ActivityTest[] = [];
  for (const entry of value) {
    if (!isRecord(entry)) return { issue: 'tests contains a non-object entry' };
    const code = activityText(entry.code);
    if (!code.trim()) return { issue: 'every test needs non-empty code' };
    const test: ActivityTest = {
      id: activityText(entry.id).trim() || `test_${nanoid(8)}`,
      name: activityText(entry.name).trim() || 'Test',
      code,
    };
    if (entry.hidden === true) test.hidden = true;
    tests.push(test);
  }
  return { tests };
}

const CODE_CHECK_TYPES = new Set(['expectTests', 'expectStdout', 'expectFile']);
const TERMINAL_CHECK_TYPES = new Set(['expectStdout', 'expectFile', 'expectState']);

function activityHints(payload: Record<string, unknown>): string[] {
  return Array.isArray(payload.hints)
    ? payload.hints
        .filter((hint): hint is string => typeof hint === 'string')
        .map((hint) => hint.trim())
        .filter(Boolean)
        .slice(0, 4)
    : [];
}

/** Attach the fields every activity family shares. */
function applyActivityCommon(content: ActivityContent, payload: Record<string, unknown>): void {
  const hints = activityHints(payload);
  if (hints.length > 0) content.hints = hints;
  const debrief = activityText(payload.debrief).trim();
  if (debrief) content.debrief = debrief;
  const concepts = normalizeConceptTags(payload.concepts);
  if (concepts) content.concepts = concepts;
  if (typeof payload.timeLimitSec === 'number' && Number.isFinite(payload.timeLimitSec)) {
    content.timeLimitSec = Math.min(Math.max(Math.round(payload.timeLimitSec), 1), 120);
  }
}

function checkBase(entry: Record<string, unknown>): {
  id: string;
  label?: string;
  points?: number;
  hidden?: boolean;
} {
  const id = activityText(entry.id).trim() || `check_${nanoid(8)}`;
  const base: { id: string; label?: string; points?: number; hidden?: boolean } = { id };
  const label = activityText(entry.label).trim();
  if (label) base.label = label;
  if (typeof entry.points === 'number' && Number.isFinite(entry.points) && entry.points >= 0) {
    base.points = entry.points;
  }
  if (entry.hidden === true) base.hidden = true;
  return base;
}

function normalizeActivityChecks(value: unknown): { checks?: CodeActivityCheck[]; issue?: string } {
  if (!Array.isArray(value) || value.length === 0) {
    return { issue: 'checks must be a non-empty array' };
  }
  const checks: CodeActivityCheck[] = [];
  for (const entry of value) {
    if (!isRecord(entry)) return { issue: 'checks contains a non-object entry' };
    const type = activityText(entry.type);
    if (!CODE_CHECK_TYPES.has(type)) {
      return {
        issue: `unsupported check type ${JSON.stringify(type)} (use expectTests, expectStdout or expectFile)`,
      };
    }
    const base = checkBase(entry);

    if (type === 'expectTests') {
      const testIds = Array.isArray(entry.testIds)
        ? entry.testIds
            .filter((candidate): candidate is string => typeof candidate === 'string')
            .map((candidate) => candidate.trim())
            .filter(Boolean)
        : [];
      checks.push(
        testIds.length > 0
          ? { ...base, type: 'expectTests', testIds }
          : { ...base, type: 'expectTests' },
      );
      continue;
    }

    if (typeof entry.expected !== 'string') {
      return { issue: `check "${base.id}" needs string expected text` };
    }
    const mode = entry.mode === 'contains' ? 'contains' : 'exact';
    if (type === 'expectFile') {
      const path = activityText(entry.path).trim();
      if (!path) return { issue: `check "${base.id}" needs a file path` };
      checks.push({ ...base, type: 'expectFile', path, expected: entry.expected, mode });
    } else {
      checks.push({ ...base, type: 'expectStdout', expected: entry.expected, mode });
    }
  }
  return { checks };
}

function isSqlCell(value: unknown): value is SqlValue {
  return (
    value === null ||
    typeof value === 'string' ||
    typeof value === 'boolean' ||
    (typeof value === 'number' && Number.isFinite(value))
  );
}

function normalizeSqlChecks(value: unknown): { checks?: SqlActivityCheck[]; issue?: string } {
  if (!Array.isArray(value) || value.length === 0) {
    return { issue: 'checks must be a non-empty array' };
  }
  const checks: SqlActivityCheck[] = [];
  for (const entry of value) {
    if (!isRecord(entry)) return { issue: 'checks contains a non-object entry' };
    if (activityText(entry.type) !== 'expectSqlRows') {
      return {
        issue: 'SQL labs use only expectSqlRows checks (each probe is a query plus expected rows)',
      };
    }
    const base = checkBase(entry);
    const sql = activityText(entry.sql).trim();
    if (!sql) return { issue: `check "${base.id}" needs a probe query` };
    if (!Array.isArray(entry.expected)) {
      return { issue: `check "${base.id}" needs an array of expected rows` };
    }
    const expected: SqlValue[][] = [];
    for (const row of entry.expected) {
      if (!Array.isArray(row)) {
        return { issue: `check "${base.id}" expected rows must be arrays` };
      }
      if (!row.every(isSqlCell)) {
        return {
          issue: `check "${base.id}" expected cells must be string, number, boolean or null`,
        };
      }
      expected.push([...row]);
    }
    checks.push({
      ...base,
      type: 'expectSqlRows',
      sql,
      expected,
      ...(entry.ordered === true ? { ordered: true } : {}),
    });
  }
  return { checks };
}

function normalizeTerminalChecks(value: unknown): {
  checks?: TerminalActivityCheck[];
  issue?: string;
} {
  if (!Array.isArray(value) || value.length === 0) {
    return { issue: 'checks must be a non-empty array' };
  }
  const checks: TerminalActivityCheck[] = [];
  for (const entry of value) {
    if (!isRecord(entry)) return { issue: 'checks contains a non-object entry' };
    const type = activityText(entry.type);
    if (!TERMINAL_CHECK_TYPES.has(type)) {
      return {
        issue: `unsupported check type ${JSON.stringify(type)} (use expectStdout, expectFile or expectState)`,
      };
    }
    const base = checkBase(entry);
    if (typeof entry.expected !== 'string') {
      return { issue: `check "${base.id}" needs string expected text` };
    }

    if (type === 'expectState') {
      const path = activityText(entry.path).trim();
      if (!path) return { issue: `check "${base.id}" needs a state path` };
      checks.push({ ...base, type: 'expectState', path, expected: entry.expected });
      continue;
    }

    const mode = entry.mode === 'contains' ? 'contains' : 'exact';
    if (type === 'expectFile') {
      const path = activityText(entry.path).trim();
      if (!path) return { issue: `check "${base.id}" needs a file path` };
      checks.push({ ...base, type: 'expectFile', path, expected: entry.expected, mode });
    } else {
      checks.push({ ...base, type: 'expectStdout', expected: entry.expected, mode });
    }
  }
  return { checks };
}

/** Normalize one model reply into a code-lab contract, or explain why it cannot be. */
function normalizeCodeActivity(parsed: unknown, language: string): ActivityNormalization {
  const payload = unwrapActivityPayload(parsed);
  if (!payload) return { issue: 'expected one JSON object describing the lab' };

  const files = normalizeActivityFiles(payload.files, 'files');
  if (files.issue || !files.files) return { issue: files.issue };
  if (files.files.length === 0) return { issue: 'files must contain at least the entry file' };

  const tests = normalizeActivityTests(payload.tests);
  if (tests.issue || !tests.tests) return { issue: tests.issue };

  const checks = normalizeActivityChecks(payload.checks);
  if (checks.issue || !checks.checks) return { issue: checks.issue };

  const reference = normalizeActivityFiles(payload.referenceFiles, 'referenceFiles');
  if (reference.issue || !reference.files) return { issue: reference.issue };

  const requestedEntry = activityText(payload.entryFile).trim();
  if (requestedEntry && !files.files.some((file) => file.path === requestedEntry)) {
    return { issue: `entryFile "${requestedEntry}" is not in files` };
  }
  const entryFile = requestedEntry || files.files[0].path;

  const content: CodeActivityContent = {
    type: 'activity',
    kind: 'code',
    language,
    entryFile,
    instructions: activityText(payload.instructions).trim(),
    files: files.files,
    tests: tests.tests,
    checks: checks.checks,
  };
  applyActivityCommon(content, payload);
  if (reference.files.length > 0) content.referenceFiles = reference.files;
  return { content };
}

/** Normalize one model reply into a SQL-lab contract. */
function normalizeSqlActivity(parsed: unknown): ActivityNormalization {
  const payload = unwrapActivityPayload(parsed);
  if (!payload) return { issue: 'expected one JSON object describing the lab' };

  const checks = normalizeSqlChecks(payload.checks);
  if (checks.issue || !checks.checks) return { issue: checks.issue };

  const content: SqlActivityContent = {
    type: 'activity',
    kind: 'sql',
    instructions: activityText(payload.instructions).trim(),
    setupSql: activityText(payload.setupSql),
    starterSql: activityText(payload.starterSql),
    checks: checks.checks,
  };
  applyActivityCommon(content, payload);
  const referenceSql = activityText(payload.referenceSql).trim();
  if (referenceSql) content.referenceSql = referenceSql;
  return { content };
}

/**
 * Normalize one model reply into a terminal-lab contract. The runtime is
 * forced to the simulation: generation must never emit an operator-gated
 * server lab, even if the model copies a runtime field from the prompt.
 */
function normalizeTerminalActivity(parsed: unknown): ActivityNormalization {
  const payload = unwrapActivityPayload(parsed);
  if (!payload) return { issue: 'expected one JSON object describing the lab' };

  const files = normalizeActivityFiles(payload.files, 'files');
  if (files.issue || !files.files) return { issue: files.issue };

  const checks = normalizeTerminalChecks(payload.checks);
  if (checks.issue || !checks.checks) return { issue: checks.issue };

  const referenceCommands = Array.isArray(payload.referenceCommands)
    ? payload.referenceCommands
        .filter((command): command is string => typeof command === 'string')
        .map((command) => command.trim())
        .filter(Boolean)
    : [];

  const content: TerminalActivityContent = {
    type: 'activity',
    kind: 'terminal',
    runtime: 'simulation',
    instructions: activityText(payload.instructions).trim(),
    files: files.files,
    checks: checks.checks,
  };
  applyActivityCommon(content, payload);
  if (referenceCommands.length > 0) content.referenceCommands = referenceCommands;
  return { content };
}

/**
 * Generate one activity lab (code, SQL, or simulated terminal).
 *
 * The bounded loop re-prompts on unparseable JSON, on a DSL structural
 * violation (path escapes, duplicate ids, missing entry file, wrong check
 * family), and on depth findings. On exhaustion the scene is rejected and the
 * report is recorded for the job model — never silently shipped as a broken
 * lab.
 */
async function generateActivityContent(
  outline: SceneOutline,
  aiCall: AICallFn,
  languageDirective?: string,
  retrievalContext?: string,
  unitContext?: string,
  log: GenerationLogger = noopGenerationLogger,
  onFailure?: (failure: SceneContentFailure) => void,
): Promise<GeneratedActivityContent | null> {
  const config = outline.activityConfig ?? { kind: 'code' as const, language: 'python' };
  const kind = config.kind;

  if (kind === 'code') {
    const requestedLanguage = (config.language ?? '').trim().toLowerCase();
    if (!['python', 'python3', 'py'].includes(requestedLanguage)) {
      log.error(
        `Activity "${outline.title}" asks for code/${config.language ?? 'no language'}; the browser runner only executes Python code labs`,
      );
      onFailure?.({ code: 'invalid-model-output' });
      return null;
    }
  } else if (kind !== 'sql' && kind !== 'terminal') {
    log.error(`Activity "${outline.title}" asks for an unsupported kind: ${String(kind)}`);
    onFailure?.({ code: 'invalid-model-output' });
    return null;
  }
  const language = 'python';
  const labKind = kind === 'code' ? 'code lab' : kind === 'sql' ? 'SQL lab' : 'terminal lab';
  const depthLevel = resolveDepthLevel(outline.depthLevel);

  const prompts = buildPrompt(PROMPT_IDS.ACTIVITY_CONTENT, {
    title: outline.title,
    description: outline.description,
    keyPoints: (outline.keyPoints || []).map((p, i) => `${i + 1}. ${p}`).join('\n'),
    language,
    labKind,
    codeLab: kind === 'code',
    sqlLab: kind === 'sql',
    terminalLab: kind === 'terminal',
    languageDirective: languageDirective || '',
    depthDirective: renderDepthDirective(depthLevel),
    unitContext: unitContext || '',
  });
  if (!prompts) {
    onFailure?.({ code: 'prompt-unavailable' });
    return null;
  }

  let baseUserPrompt = prompts.user;
  if (retrievalContext) {
    baseUserPrompt = `${prompts.user}\n\n## Source Material (ground the task scenario here; never invent facts the sources do not state)\n\n${retrievalContext}`;
  }

  const maxAttempts = readGenerationProfile().contentAttempts + 1;
  let depthFeedback: string | undefined;
  let parseFeedback: string | undefined;

  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    let attemptUserPrompt = depthFeedback
      ? `${baseUserPrompt}\n\n## Depth Correction Required\n\n${depthFeedback}`
      : baseUserPrompt;
    if (parseFeedback) {
      attemptUserPrompt = `${attemptUserPrompt}\n\n## Output Format Correction Required\n\n${parseFeedback}`;
    }

    const response = await aiCall(prompts.system, attemptUserPrompt);
    const parsed = parseJsonResponse<unknown>(response, { logger: log });
    if (parsed === null || typeof parsed !== 'object') {
      log.error(`Failed to parse activity response for: ${outline.title}`);
      if (attempt < maxAttempts) {
        parseFeedback =
          'Your previous reply could not be parsed as one JSON object. Reply with ONLY the lab object: no markdown fences, no array, no prose before or after.';
        continue;
      }
      onFailure?.({ code: 'invalid-model-output' });
      return null;
    }

    const normalized =
      kind === 'code'
        ? normalizeCodeActivity(parsed, language)
        : kind === 'sql'
          ? normalizeSqlActivity(parsed)
          : normalizeTerminalActivity(parsed);
    if (!normalized.content) {
      log.error(
        `Activity payload rejected for "${outline.title}": ${normalized.issue ?? 'unknown shape'}`,
      );
      if (attempt < maxAttempts) {
        parseFeedback = `Your previous reply broke the lab contract: ${normalized.issue ?? 'unknown shape'}. Return the corrected JSON object.`;
        continue;
      }
      onFailure?.({ code: 'invalid-model-output' });
      return null;
    }

    const validation = validateActivityContent(normalized.content);
    if (!validation.valid) {
      const detail = validation.errors
        .slice(0, 6)
        .map((error) => `${error.path || '/'} ${error.message}`)
        .join('; ');
      log.error(`Activity contract failed for "${outline.title}": ${detail}`);
      if (attempt < maxAttempts) {
        parseFeedback = `Your previous reply broke the structural lab contract: ${detail}. Fix every listed issue and return the corrected JSON object.`;
        continue;
      }
      onFailure?.({ code: 'invalid-model-output' });
      return null;
    }

    const depthReport =
      normalized.content.kind === 'code'
        ? validateActivityDepth(outline, normalized.content)
        : normalized.content.kind === 'sql'
          ? validateSqlActivityDepth(outline, normalized.content)
          : validateTerminalActivityDepth(outline, normalized.content);
    if (depthReport.adequate) {
      if (attempt > 1) {
        recordSceneDepthSummary(outline.id, { reworked: true, attempts: attempt, findings: [] });
      }
      return normalized.content;
    }

    if (attempt < maxAttempts) {
      depthFeedback = summarizeDepthFindings(depthReport);
      log.warn(
        `Activity depth contract not met for "${outline.title}" (attempt ${attempt}/${maxAttempts}); re-prompting with ${depthReport.findings.length} finding(s)`,
      );
      continue;
    }

    recordSceneDepthReport(outline.id, depthReport);
    recordSceneDepthSummary(outline.id, {
      reworked: true,
      attempts: attempt,
      findings: depthReport.findings.map((finding) => `activity depth: ${finding}`),
    });
    // Consistent with the slide path: a depth finding is a quality signal, not
    // missing content. Discarding a usable activity here made the outer job
    // retry the same outline forever, so keep it and surface the debt in QA.
    log.warn(
      `Activity depth contract still unmet for "${outline.title}" after ${maxAttempts} attempts; keeping generated content: ${depthReport.findings.join('; ')}`,
    );
    return normalized.content;
  }

  return null;
}

/**
 * Generate quiz content
 */
async function generateQuizContent(
  outline: SceneOutline,
  aiCall: AICallFn,
  languageDirective?: string,
  retrievalContext?: string,
  unitContext?: string,
  log: GenerationLogger = noopGenerationLogger,
  onFailure?: (failure: SceneContentFailure) => void,
  verifyQuizAnswers?: QuizAnswerVerifier,
  allOutlines?: readonly SceneOutline[],
): Promise<GeneratedQuizContent | null> {
  const quizConfig = outline.quizConfig || {
    questionCount: 3,
    difficulty: 'medium',
    questionTypes: ['single'],
  };
  const depthLevel = resolveDepthLevel(outline.depthLevel);
  const depthFloor = COURSE_DEPTH_FLOORS[depthLevel];

  const prompts = buildPrompt(PROMPT_IDS.QUIZ_CONTENT, {
    title: outline.title,
    description: outline.description,
    keyPoints: (outline.keyPoints || []).map((p, i) => `${i + 1}. ${p}`).join('\n'),
    questionCount: quizConfig.questionCount,
    difficulty: quizConfig.difficulty,
    questionTypes: quizConfig.questionTypes.join(', '),
    languageDirective: languageDirective || '',
    depthDirective: renderDepthDirective(depthLevel),
    unitContext: unitContext || '',
  });

  if (!prompts) {
    onFailure?.({ code: 'prompt-unavailable' });
    return null;
  }

  let baseUserPrompt = prompts.user;
  if (retrievalContext) {
    baseUserPrompt = `${prompts.user}\n\n## Source Material (ground your questions here)\n\n${retrievalContext}\n\n${citationInstruction(depthFloor.minCitations, 'questions/analyses')}`;
  }

  log.debug(`Generating quiz content for: ${outline.title}`);
  // Depth contract: the quiz must carry its configured question count with
  // substantive stems, plausible distractors, and explanations. Bounded
  // corrective re-prompts; on exhaustion the content is rejected with the
  // report recorded for the job model/UI.
  const maxAttempts = readGenerationProfile().contentAttempts + 1;
  let depthFeedback: string | undefined;
  let parseFeedback: string | undefined;

  const finalizeQuestions = (items: QuizQuestion[]): GeneratedQuizContent => ({
    questions: attachQuizRemediation(items, outline, allOutlines ?? []),
  });

  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    let attemptUserPrompt = depthFeedback
      ? `${baseUserPrompt}\n\n## Depth Correction Required\n\n${depthFeedback}`
      : baseUserPrompt;
    if (parseFeedback) {
      attemptUserPrompt = `${attemptUserPrompt}\n\n## Output Format Correction Required\n\n${parseFeedback}`;
    }

    const response = await aiCall(prompts.system, attemptUserPrompt);

    const generatedQuestions = parseJsonResponse<QuizQuestion[]>(response);

    if (!generatedQuestions || !Array.isArray(generatedQuestions)) {
      log.error(`Failed to parse AI response for: ${outline.title}`);
      if (attempt < maxAttempts) {
        parseFeedback =
          'Your previous reply could not be parsed as the required JSON schema. Reply with ONLY the JSON array of question objects: no markdown fences, no prose before or after.';
        continue;
      }
      onFailure?.({ code: 'invalid-model-output' });
      return null;
    }

    log.debug(`Got ${generatedQuestions.length} questions for: ${outline.title}`);

    // Ensure each question has an ID and normalize options format.
    // Plain strings become letter/content pairs. Object fields stay as written.
    const questions: QuizQuestion[] = generatedQuestions.map((q) => {
      const isText = q.type === 'short_answer';
      const isNumeric = q.type === 'numeric';
      const isOrdering = q.type === 'ordering';
      const isMatching = q.type === 'matching';
      const isChoice = q.type === 'single' || q.type === 'multiple';
      const rawOptions =
        isText || isNumeric
          ? undefined
          : isOrdering
            ? normalizeOrderingOptions(q as unknown as Record<string, unknown>)
            : normalizeQuizOptions(q.options);
      // Rationales/misconceptions describe a choice. Ordering items and
      // matching pairs are not distractors, so a model that decorates them
      // anyway must not leak those notes into playback or video export.
      const options = isChoice ? rawOptions : stripQuizOptionNotes(rawOptions);
      const matches = isMatching
        ? stripQuizOptionNotes(
            normalizeQuizOptions(
              (q as unknown as Record<string, unknown>).matches as unknown[] | undefined,
            ),
          )
        : undefined;
      const answer =
        isText || isOrdering || isMatching
          ? undefined
          : isNumeric
            ? normalizeNumericAnswer(q as unknown as Record<string, unknown>)
            : normalizeQuizAnswer(q as unknown as Record<string, unknown>, options);
      const tolerance = isNumeric ? normalizeNumericTolerance(q.tolerance) : undefined;
      const unit = isNumeric && typeof q.unit === 'string' ? q.unit.trim() || undefined : undefined;
      const concepts = normalizeConceptTags((q as unknown as Record<string, unknown>).concepts);
      return {
        ...q,
        id: q.id || `q_${nanoid(8)}`,
        options: withoutCorrectMisconception(options, answer),
        answer,
        hasAnswer: isText ? false : true,
        concepts,
        ...(isNumeric ? { tolerance, unit } : { tolerance: undefined, unit: undefined }),
        ...(isMatching ? { matches } : { matches: undefined }),
      };
    });

    // Choice-option contract (letter values, answer keys that reference
    // them): a violation is a format miss, so it takes the same bounded
    // corrective re-prompt as an unparseable reply.
    const contractFailure = findQuizOptionsContractFailure(questions);
    if (contractFailure) {
      log.error(`Quiz question contract failed for "${outline.title}": ${contractFailure}`);
      if (attempt < maxAttempts) {
        const matchingIssue = contractFailure.includes('matching');
        const orderingIssue = contractFailure.includes('ordering');
        const numericIssue = contractFailure.includes('numeric');
        parseFeedback = `Your previous reply broke the quiz question contract (${contractFailure}). ${
          numericIssue
            ? 'A numeric question has no options: give one finite number as "answer" (a string array) and a non-negative "tolerance".'
            : orderingIssue
              ? 'An ordering question lists its items in the correct order in "options" (at least two distinct items) and has no "answer" key.'
              : matchingIssue
                ? 'A matching question has one left item in "options" and its partner in "matches", aligned by index; both lists need the same length, at least two pairs, and distinct right-hand labels.'
                : 'Every choice option must be { "label": "<content>", "value": "<one letter A-Z>" } and "answer" must list those letters.'
        }`;
        continue;
      }
      onFailure?.({ code: 'invalid-model-output' });
      return null;
    }

    const depthReport = validateQuizDepth(outline, questions, retrievalContext);
    if (depthReport.adequate) {
      // Blind answer verification runs only after the quiz is otherwise
      // acceptable: a structurally rejected deck is re-prompted for its own
      // findings first, and there is no point paying a verifier twice.
      const disagreements = await verifyQuizAnswersSafely(
        verifyQuizAnswers,
        questions,
        outline.title,
        log,
      );
      if (disagreements.length > 0) {
        if (attempt < maxAttempts) {
          depthFeedback = summarizeQuizAnswerDisagreements(disagreements);
          log.warn(
            `Quiz answer verification disagreed for "${outline.title}" (attempt ${attempt}/${maxAttempts}); re-prompting with ${disagreements.length} key finding(s)`,
          );
          continue;
        }
        // The quiz met every structural/depth contract; a cheap blind solve is
        // not grounds to reject it. Keep the generated keys and record the
        // disagreement in the depth summary for the caller to surface.
        const findings = disagreements.map(
          (finding) =>
            `answer key for question ${finding.questionId} may be wrong: key says ${finding.marked.join(', ')}, blind solve chose ${finding.solved.join(', ')}`,
        );
        recordSceneDepthSummary(outline.id, { reworked: true, attempts: attempt, findings });
        log.error(
          `Quiz answer verification still disagreed for "${outline.title}" after ${maxAttempts} attempt(s); keeping the generated keys: ${findings.join('; ')}`,
        );
        return finalizeQuestions(questions);
      }
      if (attempt > 1) {
        recordSceneDepthSummary(outline.id, { reworked: true, attempts: attempt, findings: [] });
      }
      return finalizeQuestions(questions);
    }

    if (attempt < maxAttempts) {
      depthFeedback = summarizeDepthFindings(depthReport);
      log.warn(
        `Quiz depth contract not met for "${outline.title}" (attempt ${attempt}/${maxAttempts}); re-prompting with ${depthReport.findings.length} finding(s)`,
      );
      continue;
    }

    recordSceneDepthReport(outline.id, depthReport);

    // Grounding repair with the same contract re-checked; still-invalid
    // quizzes are rejected below.
    if (retrievalContext) {
      const grounded = groundPayloadCitations(questions, retrievalContext);
      const groundedReport = validateQuizDepth(outline, grounded, retrievalContext);
      if (groundedReport.adequate) {
        recordSceneDepthSummary(outline.id, {
          reworked: true,
          attempts: attempt,
          findings: ['citation markers re-attributed to supporting sources'],
        });
        log.info(`Citation grounding repaired for quiz "${outline.title}" after ${maxAttempts} attempts`);
        return finalizeQuestions(grounded);
      }
    }

    recordSceneDepthSummary(outline.id, {
      reworked: true,
      attempts: attempt,
      findings: depthReport.findings.map((finding) => `quiz depth: ${finding}`),
    });
    // Same rule as slides: do not throw away a usable quiz because a citation
    // floor was missed. The outer job cannot heal it by re-running the same
    // prompt, so keep the content and let the audit report the finding.
    log.warn(
      `Quiz depth contract still unmet for "${outline.title}" after ${maxAttempts} attempts; keeping generated content: ${depthReport.findings.join('; ')}`,
    );
    return finalizeQuestions(questions);
  }

  return null;
}

const QUIZ_OPTION_VALUE = /^[A-Z]$/;

/**
 * Reason a built quiz breaks a question contract, or null when it holds.
 *
 * Choice questions need a non-empty option list whose `value`s are single
 * ASCII letters A-Z, and every answer entry must equal one of those values.
 * Ordering questions carry the correct sequence in `options` (at least two
 * distinct items) and no answer key.
 * Matching questions need equal-length `options` and `matches` columns with
 * distinct labels, and no answer key.
 * Numeric questions need one finite answer and a non-negative tolerance.
 * Short-answer questions are skipped.
 */
export function findQuizOptionsContractFailure(questions: readonly QuizQuestion[]): string | null {
  for (let index = 0; index < questions.length; index += 1) {
    const question = questions[index];
    if (!question) continue;

    const where = question.id ? `question ${index + 1} (${question.id})` : `question ${index + 1}`;
    if (question.type === 'matching') {
      const left = question.options;
      const right = question.matches;
      if (!left || left.length < 2) {
        return `${where}: matching question needs at least two pairs`;
      }
      if (!right || right.length !== left.length) {
        return `${where}: matching question needs one right-hand item per left item`;
      }
      const leftValues = new Set<string>();
      for (const item of left) {
        if (typeof item.value !== 'string' || item.value === '') {
          return `${where}: matching left item is missing its value`;
        }
        if (typeof item.label !== 'string' || item.label.trim() === '') {
          return `${where}: matching left item is missing its label`;
        }
        if (leftValues.has(item.value)) {
          return `${where}: matching left item value ${JSON.stringify(item.value)} is repeated`;
        }
        leftValues.add(item.value);
      }
      const rightValues = new Set<string>();
      const rightLabels = new Set<string>();
      for (const item of right) {
        if (typeof item.value !== 'string' || item.value === '') {
          return `${where}: matching right item is missing its value`;
        }
        if (rightValues.has(item.value)) {
          return `${where}: matching right item value ${JSON.stringify(item.value)} is repeated`;
        }
        rightValues.add(item.value);
        const label = item.label.trim();
        if (label === '') {
          return `${where}: matching right item is missing its label`;
        }
        if (rightLabels.has(label)) {
          return `${where}: matching right label ${JSON.stringify(label)} is repeated and would be ambiguous`;
        }
        rightLabels.add(label);
      }
      continue;
    }
    if (question.type === 'ordering') {
      const items = question.options;
      if (!items || items.length < 2) {
        return `${where}: ordering question needs at least two items`;
      }
      const seen = new Set<string>();
      for (const item of items) {
        if (typeof item.value !== 'string' || item.value === '') {
          return `${where}: ordering item is missing its value`;
        }
        if (typeof item.label !== 'string' || item.label.trim() === '') {
          return `${where}: ordering item is missing its label`;
        }
        if (seen.has(item.value)) {
          return `${where}: ordering item value ${JSON.stringify(item.value)} is repeated`;
        }
        seen.add(item.value);
      }
      continue;
    }
    if (question.type === 'numeric') {
      const key = question.answer?.[0];
      if (key === undefined || key.trim() === '' || !Number.isFinite(Number(key))) {
        return `${where}: numeric question needs one numeric answer`;
      }
      if (
        question.tolerance !== undefined &&
        (!Number.isFinite(question.tolerance) || question.tolerance < 0)
      ) {
        return `${where}: numeric tolerance must be a non-negative number`;
      }
      continue;
    }
    if (question.type === 'short_answer') continue;

    const options = question.options;
    if (!options || options.length === 0) {
      return `${where}: choice question has no options`;
    }

    for (let optionIndex = 0; optionIndex < options.length; optionIndex += 1) {
      const value = options[optionIndex]?.value;
      if (typeof value !== 'string' || !QUIZ_OPTION_VALUE.test(value)) {
        const shown = JSON.stringify(value);
        return `${where}: option ${optionIndex + 1} value ${shown} is not a single letter A-Z`;
      }
    }

    const answer = question.answer;
    if (!answer || answer.length === 0) {
      return `${where}: answer key does not reference an option value`;
    }

    const values = new Set(options.map((option) => option.value));
    for (const entry of answer) {
      if (!values.has(entry)) {
        return `${where}: answer ${JSON.stringify(entry)} does not match an option value`;
      }
    }
  }

  return null;
}

// ==================== Specialized scene content (Phase 2 §15.4b) ====================
// Exercise / derivation / glossary / reading scenes generate a STRUCTURED
// payload (problems with worked solutions, latex steps, term pairs, annotated
// reading items), validate it against the kind's depth floor with the same
// bounded corrective loop as slides/quizzes, then render it into slide
// elements via lib/generation/specialized-scene-render.ts. The resulting
// scene is a standard slide; the depth contract is what distinguishes the
// kinds.

/**
 * Precision-first citation instruction. The old wording pushed for a quota of
 * markers, which led the model to guess a source when none actually stated the
 * claim — the main cause of depth-contract citation rejections. Accuracy now
 * outranks the quota: an uncited claim is preferable to a misattributed one.
 */
function citationInstruction(minCitations: number, target: string): string {
  return `Citation requirements: cite at least ${minCitations} ${target}, but ONLY with a marker whose listed source text actually contains that claim's specific facts or key terms. A source being topically related is not enough — if no listed source states the claim, leave it uncited rather than guessing a marker. Never cite a marker that is not listed above.`;
}

interface StructuredSceneOptions {
  languageDirective?: string;
  retrievalContext?: string;
  log?: GenerationLogger;
  unitContext?: string;
}

/**
 * Shared driver: build the kind's prompt, run the bounded depth-corrective
 * loop against the structured validator, and return the accepted payload
 * (or null with the report recorded on exhaustion).
 */
/**
 * Ground every string field of a structured payload: re-attribute markers the
 * model misattributed to the source that actually supports each claim. The
 * contract is then re-validated unchanged — a payload that still fails is
 * rejected, not shipped.
 */
function groundPayloadCitations<T>(payload: T, retrievalContext: string): T {
  const walk = (value: unknown): unknown => {
    if (typeof value === 'string') {
      return repairCitationSupport(value, retrievalContext).text;
    }
    if (Array.isArray(value)) return value.map(walk);
    if (value && typeof value === 'object') {
      const out: Record<string, unknown> = {};
      for (const [key, nested] of Object.entries(value)) out[key] = walk(nested);
      return out;
    }
    return value;
  };
  return walk(payload) as T;
}

async function generateValidatedStructured<T>(
  outline: SceneOutline,
  promptId: PromptId,
  aiCall: AICallFn,
  validate: (payload: T) => DepthReport,
  options: StructuredSceneOptions,
): Promise<T | null> {
  const log = options.log ?? noopGenerationLogger;
  const depthLevel = resolveDepthLevel(outline.depthLevel);
  const prompts = buildPrompt(promptId, {
    title: outline.title,
    description: outline.description,
    keyPoints: (outline.keyPoints || []).map((p, i) => `${i + 1}. ${p}`).join('\n'),
    languageDirective: options.languageDirective || '',
    depthDirective: renderDepthDirective(depthLevel),
    unitContext: options.unitContext || '',
  });
  if (!prompts) return null;

  let baseUserPrompt = prompts.user;
  if (options.retrievalContext) {
    baseUserPrompt = `${prompts.user}\n\n## Source Material (ground your content here)\n\n${options.retrievalContext}\n\n${citationInstruction(COURSE_DEPTH_FLOORS[depthLevel].minCitations, 'of your claims')}`;
  }

  const maxAttempts = readGenerationProfile().contentAttempts + 1;
  let depthFeedback: string | undefined;
  let parseFeedback: string | undefined;

  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    let attemptUserPrompt = depthFeedback
      ? `${baseUserPrompt}\n\n## Depth Correction Required\n\n${depthFeedback}`
      : baseUserPrompt;
    if (parseFeedback) {
      attemptUserPrompt = `${attemptUserPrompt}\n\n## Output Format Correction Required\n\n${parseFeedback}`;
    }

    const response = await aiCall(prompts.system, attemptUserPrompt);
    const payload = parseJsonResponse<T>(response);
    if (!payload || typeof payload !== 'object') {
      log.error(`Failed to parse AI response for: ${outline.title}`);
      if (attempt < maxAttempts) {
        parseFeedback =
          'Your previous reply could not be parsed as the required JSON schema. Reply with ONLY the JSON object required by the schema: no markdown fences, no prose before or after.';
        continue;
      }
      return null;
    }

    const depthReport = validate(payload);
    if (depthReport.adequate) {
      if (attempt > 1) {
        recordSceneDepthSummary(outline.id, { reworked: true, attempts: attempt, findings: [] });
      }
      return payload;
    }

    if (attempt < maxAttempts) {
      depthFeedback = summarizeDepthFindings(depthReport);
      log.warn(
        `Specialized depth contract not met for "${outline.title}" (attempt ${attempt}/${maxAttempts}); re-prompting with ${depthReport.findings.length} finding(s)`,
      );
      continue;
    }

    recordSceneDepthReport(outline.id, depthReport);

    // Grounding repair: re-attribute misattributed markers to the source that
    // actually supports each claim, then re-validate with the SAME contract.
    // It is not a bypass — a payload that still fails is kept with a finding.
    let finalPayload: T & object = payload;
    if (options.retrievalContext) {
      const grounded = groundPayloadCitations(payload, options.retrievalContext);
      finalPayload = grounded as T & object;
      const groundedReport = validate(grounded);
      if (groundedReport.adequate) {
        recordSceneDepthSummary(outline.id, {
          reworked: true,
          attempts: attempt,
          findings: ['citation markers re-attributed to supporting sources'],
        });
        log.info(`Citation grounding repaired for "${outline.title}" after ${maxAttempts} attempts`);
        return grounded;
      }
    }

    recordSceneDepthSummary(outline.id, {
      reworked: true,
      attempts: attempt,
      findings: depthReport.findings.map((finding) => `specialized depth: ${finding}`),
    });
    log.warn(
      `Specialized depth contract still unmet for "${outline.title}" after ${maxAttempts} attempts; keeping generated content: ${depthReport.findings.join('; ')}`,
    );
    return finalPayload;
  }

  return null;
}

type NormalizedQuizOption = {
  value: string;
  label: string;
  misconception?: string;
  rationale?: string;
};

/** Run the rendered elements through the standard slide post-pipeline. */
function finalizeRenderedElements(
  rawElements: GeneratedSlideData['elements'],
): GeneratedSlideContent {
  const fixedElements = fixElementDefaults(rawElements);
  const latexProcessedElements = processLatexElements(fixedElements);
  const processedElements: PPTElement[] = latexProcessedElements.map((el) => ({
    ...el,
    id: `${el.type}_${nanoid(8)}`,
    rotate: 0,
  })) as PPTElement[];
  return { elements: processedElements };
}

async function generateExerciseContent(
  outline: SceneOutline,
  aiCall: AICallFn,
  languageDirective?: string,
  retrievalContext?: string,
  unitContext?: string,
): Promise<GeneratedSlideContent | null> {
  const payload = await generateValidatedStructured<GeneratedExerciseContent>(
    outline,
    PROMPT_IDS.EXERCISE_CONTENT,
    aiCall,
    (parsed) => validateExerciseDepth(outline, parsed.problems ?? [], { retrievalContext }),
    { languageDirective, retrievalContext, unitContext },
  );
  if (!payload) return null;
  return finalizeRenderedElements(renderExerciseToElements(outline, payload.problems ?? []));
}

async function generateDerivationContent(
  outline: SceneOutline,
  aiCall: AICallFn,
  languageDirective?: string,
  retrievalContext?: string,
  unitContext?: string,
): Promise<GeneratedSlideContent | null> {
  const payload = await generateValidatedStructured<GeneratedDerivationContent>(
    outline,
    PROMPT_IDS.DERIVATION_CONTENT,
    aiCall,
    (parsed) => validateDerivationDepth(outline, parsed.steps ?? [], { retrievalContext }),
    { languageDirective, retrievalContext, unitContext },
  );
  if (!payload) return null;
  return finalizeRenderedElements(renderDerivationToElements(outline, payload.steps ?? []));
}

async function generateGlossaryContent(
  outline: SceneOutline,
  aiCall: AICallFn,
  languageDirective?: string,
  unitContext?: string,
): Promise<GeneratedSlideContent | null> {
  const payload = await generateValidatedStructured<GeneratedGlossaryContent>(
    outline,
    PROMPT_IDS.GLOSSARY_CONTENT,
    aiCall,
    (parsed) => validateGlossaryDepth(outline, parsed.terms ?? []),
    { languageDirective, unitContext },
  );
  if (!payload) return null;
  return finalizeRenderedElements(renderGlossaryToElements(outline, payload.terms ?? []));
}

async function generateReadingContent(
  outline: SceneOutline,
  aiCall: AICallFn,
  languageDirective?: string,
  unitContext?: string,
): Promise<GeneratedSlideContent | null> {
  const payload = await generateValidatedStructured<GeneratedReadingContent>(
    outline,
    PROMPT_IDS.READING_CONTENT,
    aiCall,
    (parsed) => validateReadingDepth(outline, parsed.items ?? [], {}),
    { languageDirective, unitContext },
  );
  if (!payload) return null;
  return finalizeRenderedElements(renderReadingToElements(outline, payload.items ?? []));
}
async function generateFreeResponseContent(
  outline: SceneOutline,
  aiCall: AICallFn,
  languageDirective?: string,
  retrievalContext?: string,
  unitContext?: string,
): Promise<GeneratedSlideContent | null> {
  const payload = await generateValidatedStructured<GeneratedFreeResponseContent>(
    outline,
    PROMPT_IDS.FREE_RESPONSE_CONTENT,
    aiCall,
    (parsed) => validateFreeResponseDepth(outline, parsed, { retrievalContext }),
    { languageDirective, retrievalContext, unitContext },
  );
  if (!payload) return null;
  return finalizeRenderedElements(renderFreeResponseToElements(outline, payload));
}

async function generateComparisonContent(
  outline: SceneOutline,
  aiCall: AICallFn,
  languageDirective?: string,
  retrievalContext?: string,
  unitContext?: string,
): Promise<GeneratedSlideContent | null> {
  const payload = await generateValidatedStructured<GeneratedComparisonContent>(
    outline,
    PROMPT_IDS.COMPARISON_CONTENT,
    aiCall,
    (parsed) => validateComparisonDepth(outline, parsed, { retrievalContext }),
    { languageDirective, retrievalContext, unitContext },
  );
  if (!payload) return null;
  return finalizeRenderedElements(renderComparisonToElements(outline, payload));
}

async function generateDataReadingContent(
  outline: SceneOutline,
  aiCall: AICallFn,
  languageDirective?: string,
  retrievalContext?: string,
  unitContext?: string,
): Promise<GeneratedSlideContent | null> {
  const payload = await generateValidatedStructured<GeneratedDataReadingContent>(
    outline,
    PROMPT_IDS.DATA_READING_CONTENT,
    aiCall,
    (parsed) => validateDataReadingDepth(outline, parsed, { retrievalContext }),
    { languageDirective, retrievalContext, unitContext, log: noopGenerationLogger },
  );
  if (!payload) return null;
  return finalizeRenderedElements(renderDataReadingToElements(outline, payload));
}

async function generateTradeoffsContent(
  outline: SceneOutline,
  aiCall: AICallFn,
  languageDirective?: string,
  retrievalContext?: string,
  unitContext?: string,
): Promise<GeneratedSlideContent | null> {
  const payload = await generateValidatedStructured<GeneratedTradeoffsContent>(
    outline,
    PROMPT_IDS.TRADEOFFS_CONTENT,
    aiCall,
    (parsed) => validateTradeoffsDepth(outline, parsed, { retrievalContext }),
    { languageDirective, retrievalContext, unitContext, log: noopGenerationLogger },
  );
  if (!payload) return null;
  return finalizeRenderedElements(renderTradeoffsToElements(outline, payload));
}

/** Drop the prose fields that only a choice option can use. */
function stripQuizOptionNotes(
  options: NormalizedQuizOption[] | undefined,
): NormalizedQuizOption[] | undefined {
  return options?.map((option) => ({ value: option.value, label: option.label }));
}

/**
 * A misconception belongs to a wrong option. Models sometimes fill it on the
 * key as well; keeping it there would show "this mistake" beside the correct
 * answer. The rationale is useful on every option and stays.
 */
function withoutCorrectMisconception(
  options: NormalizedQuizOption[] | undefined,
  answer: string[] | undefined,
): NormalizedQuizOption[] | undefined {
  if (!options || !answer || answer.length === 0) return options;
  const correct = new Set(answer);
  return options.map((option) =>
    correct.has(option.value) && option.misconception
      ? {
          value: option.value,
          label: option.label,
          ...(option.rationale ? { rationale: option.rationale } : {}),
        }
      : option,
  );
}

/**
 * Normalize quiz options from AI response.
 * AI may generate plain strings ["OptionA", "OptionB"] or QuizOption objects.
 * Plain strings become { value: "A", label: "OptionA" }. Object `value` and
 * `label` are kept as provided - a letter in `label` with content in `value`
 * is not swapped.
 */
export function normalizeQuizOptions(
  options: unknown[] | undefined,
): NormalizedQuizOption[] | undefined {
  if (!options || !Array.isArray(options)) return undefined;

  return options.map((opt, index) => {
    const letter = String.fromCharCode(65 + index); // A, B, C, D...

    if (typeof opt === 'string') {
      return { value: letter, label: opt };
    }

    if (typeof opt === 'object' && opt !== null) {
      const obj = opt as Record<string, unknown>;
      const misconception = normalizeOptionNote(obj.misconception);
      const rationale = normalizeOptionNote(obj.rationale);
      return {
        value: typeof obj.value === 'string' ? obj.value : letter,
        label: typeof obj.label === 'string' ? obj.label : String(obj.value || obj.text || letter),
        ...(misconception ? { misconception } : {}),
        ...(rationale ? { rationale } : {}),
      };
    }

    return { value: letter, label: String(opt) };
  });
}

/**
 * Normalize an ordering question's items. The stored item order is the answer
 * key, so a model that also emits an explicit sequence through the usual
 * `answer` / `correctAnswer` aliases is honored by permuting the items into
 * that order. An incomplete, repeated or unknown sequence is ignored rather
 * than partially applied — the listed order remains the key.
 */
export function normalizeOrderingOptions(
  question: Record<string, unknown>,
): NormalizedQuizOption[] | undefined {
  const options = normalizeQuizOptions(question.options as unknown[] | undefined);
  if (!options) return undefined;
  const raw = question.answer ?? question.correctAnswer ?? question.correct_answer;
  if (raw === undefined || raw === null) return options;
  const key = (Array.isArray(raw) ? raw : [raw]).map(String);
  if (key.length !== options.length) return options;
  const byValue = new Map(options.map((option) => [option.value, option]));
  const ordered: NormalizedQuizOption[] = [];
  for (const value of key) {
    const option = byValue.get(value);
    if (!option || ordered.includes(option)) return options;
    ordered.push(option);
  }
  return ordered;
}

/**
 * Normalize quiz answer from AI response.
 * AI may generate correctAnswer as string or string[], under various field names.
 * This normalizes to string[] format matching option values.
 *
 * The LLM writes the answer key inconsistently, as option CONTENT ("(6, 2)")
 * or as a LETTER ("A"). Only exact, unique alignment is resolved: an entry
 * that equals exactly one option value, or exactly one option label, becomes
 * that option's value. Formatting variants (case, whitespace, full-width
 * forms, wrapper punctuation) are NOT normalized, and ambiguous entries (two
 * options sharing a value or a label) are left untouched — consistent with
 * the grading-side resolver, which must not accept a variant a stored key
 * would never resolve to.
 */
export function normalizeQuizAnswer(
  question: Record<string, unknown>,
  options?: { value: string; label: string }[],
): string[] | undefined {
  // AI might use "correctAnswer", "answer", or "correct_answer"
  const raw =
    question.answer ??
    question.correctAnswer ??
    (question as Record<string, unknown>).correct_answer;
  if (!raw) return undefined;

  const answers = (Array.isArray(raw) ? raw : [raw]).map(String);

  if (!options || options.length === 0) {
    return answers;
  }

  // Exact alignment only (per review): value or label must match the answer
  // byte-for-byte; no case folding, whitespace/Unicode normalization, or
  // wrapper interpretation. Fail closed on ambiguity: convert only when
  // exactly one distinct option value matches.
  return answers.map((a) => {
    const valueMatches = options.filter((o) => o.value === a);
    const labelMatches = options.filter((o) => o.label === a);
    const candidates = new Set<string>();
    for (const o of valueMatches) candidates.add(o.value);
    for (const o of labelMatches) candidates.add(o.value);
    if (candidates.size === 1) return [...candidates][0];
    return a;
  });
}

/**
 * Normalize a numeric answer key to one canonical finite number string.
 * Accepts the same aliases the choice normalizer does; returns undefined when
 * the model did not provide a usable number, so the contract check can report
 * it and the bounded re-prompt can fix it.
 */
export function normalizeNumericAnswer(question: Record<string, unknown>): string[] | undefined {
  const raw = question.answer ?? question.correctAnswer ?? question.correct_answer;
  const first = Array.isArray(raw) ? raw[0] : raw;
  if (first === undefined || first === null || first === '') return undefined;
  const text = String(first).trim();
  // Same comma convention as the learner-side parser: a thousands group unless
  // it follows a leading zero (0,392 is a decimal comma).
  const normalized =
    /^-?\d{1,3}(?:,\d{3})+$/.test(text) && !/^-?0,\d{3}$/.test(text)
      ? text.replace(/,/g, '')
      : text.replace(',', '.');
  const value = Number(normalized);
  return Number.isFinite(value) ? [String(value)] : undefined;
}

/** A numeric tolerance is finite; negatives are preserved so the contract
 * check can reject the reply instead of silently changing its meaning. */
export function normalizeNumericTolerance(value: unknown): number | undefined {
  if (value === undefined || value === null || value === '') return undefined;
  const tolerance = Number(value);
  return Number.isFinite(tolerance) ? tolerance : undefined;
}

/**
 * Generate PBL project content.
 *
 * Uses the v2 single-call planner first, then the v2 loop planner.
 */
export class PBLGenerationError extends Error {
  readonly statusCode?: number;

  constructor(message: string, options?: ErrorOptions & { statusCode?: number }) {
    super(message, options);
    this.name = 'PBLGenerationError';
    this.statusCode = options?.statusCode;
  }
}

function plannerErrorStatus(error: unknown, seen = new Set<unknown>()): number | undefined {
  if (!error || seen.has(error) || typeof error !== 'object') return undefined;
  seen.add(error);

  const record = error as Record<string, unknown>;
  const raw = record.statusCode ?? record.status ?? record.status_code;
  // Numeric strings count too, consistent with llm-error-response.ts.
  const status =
    typeof raw === 'number' ? raw : typeof raw === 'string' ? Number.parseInt(raw, 10) : Number.NaN;
  if (Number.isInteger(status) && status >= 400 && status <= 599) {
    return status;
  }

  return plannerErrorStatus(record.cause, seen) ?? plannerErrorStatus(record.lastError, seen);
}

async function generatePBLSceneContent(
  outline: SceneOutline,
  aiCall: AICallFn,
  languageDirective?: string,
  targetLanguage?: string,
  userRequirements?: UserRequirements,
  pblLoopFallback?: (input: PBLPlannerV2Input) => Promise<PBLProjectV2>,
  languageModel?: unknown,
  log: GenerationLogger = noopGenerationLogger,
): Promise<GeneratedPBLContent | null> {
  const pblConfig = outline.pblConfig;
  if (!pblConfig) {
    log.error(`PBL outline "${outline.title}" missing pblConfig`);
    return null;
  }

  log.info(`Generating PBL content for: ${outline.title}`);

  const plannerInput: PBLPlannerV2Input = {
    outline,
    courseContext: {
      allOutlines: [outline],
      languageDirective: languageDirective || DEFAULT_LANGUAGE_DIRECTIVE,
    },
    user: userRequirements
      ? {
          nickname: userRequirements.userNickname,
          bio: userRequirements.userBio,
          requirement: userRequirements.requirement,
        }
      : undefined,
    targetLanguage,
    languageModel: languageModel ?? undefined,
  };

  try {
    const projectV2 = await generatePBLV2ProjectSingleCall(plannerInput, aiCall, { logger: log });
    log.info(
      `PBL v2 generated (single-call): ${projectV2.milestones.length} milestones, ${projectV2.roles.length} roles`,
    );
    return { projectV2 };
  } catch (singleCallError) {
    const message =
      singleCallError instanceof PlannerV2Error
        ? `validation failed: ${singleCallError.message}`
        : singleCallError instanceof Error
          ? singleCallError.message
          : String(singleCallError);
    log.warn(`PBL v2 generation failed (single-call: ${message}).`);

    // Provider/HTTP failures and cancellations skip the loop fallback: the
    // loop planner would hit the same provider again (or run against an
    // abort the user already issued). Everything else — schema/parse
    // failures wrapped in PlannerV2Error, unexpected runtime errors — may
    // still succeed on the loop path, so fall through to it.
    // This deliberately widens the app original's DOMException-only check for bare-Node consumers.
    const skipLoopFallback =
      plannerErrorStatus(singleCallError) !== undefined ||
      isAbortError(singleCallError) ||
      isLlmOutputTruncatedFailure(singleCallError);

    if (pblLoopFallback && !skipLoopFallback) {
      try {
        const projectV2 = await pblLoopFallback(plannerInput);
        log.info(
          `PBL v2 generated (injected loop fallback): ${projectV2.milestones.length} milestones, ${projectV2.roles.length} roles`,
        );
        return { projectV2 };
      } catch (fallbackError) {
        throw new PBLGenerationError(
          `PBL v2 generation failed for "${outline.title}" after all planner attempts.`,
          {
            cause: fallbackError,
            statusCode: plannerErrorStatus(fallbackError) ?? plannerErrorStatus(singleCallError),
          },
        );
      }
    }

    throw new PBLGenerationError(
      pblLoopFallback
        ? `PBL v2 generation failed for "${outline.title}" after all planner attempts.`
        : `PBL v2 generation failed for "${outline.title}" and no loop fallback was provided.`,
      { cause: singleCallError, statusCode: plannerErrorStatus(singleCallError) },
    );
  }
}

/**
 * Extract HTML document from AI response.
 * Tries to find <!DOCTYPE html>...</html> first, then falls back to code block extraction.
 */
function extractHtml(
  response: string,
  log: GenerationLogger = noopGenerationLogger,
): string | null {
  // The extractor trims leading prose and tolerates case/attribute variants,
  // so a chatty reply ("I'll create a complete…") is not a failed generation.
  const document = extractHtmlDocument(response);
  if (document) return document;

  log.error('Could not extract HTML from response');
  log.error('Response preview:', response.substring(0, 200));
  return null;
}

// ==================== Ultra Mode Widget Generation ====================

/**
 * Generate widget content based on widget type (Ultra Mode)
 */
export async function generateWidgetContent(
  outline: SceneOutline,
  aiCall: AICallFn,
  languageDirective?: string,
  options: {
    allowProceduralSkill?: boolean;
    logger?: GenerationLogger;
    onFailure?: (failure: SceneContentFailure) => void;
    verifyWidgetClaims?: WidgetVerifier;
  } = {},
): Promise<GeneratedInteractiveContent | null> {
  const log = options.logger ?? noopGenerationLogger;
  const widgetType = outline.widgetType;
  const widgetOutline = outline.widgetOutline;

  if (!widgetType || !widgetOutline) {
    log.warn(`Interactive outline missing widget config, falling back to standard interactive`);
    return null;
  }

  // Select appropriate prompt based on widget type
  let promptId: PromptId;
  let variables: Record<string, unknown>;

  switch (widgetType) {
    case 'simulation':
      promptId = PROMPT_IDS.SIMULATION_CONTENT;
      variables = {
        conceptName: widgetOutline.concept || outline.title,
        conceptOverview: outline.description,
        keyPoints: (outline.keyPoints || []).join('\n'),
        variables: widgetOutline.keyVariables?.join(', ') || '',
        designIdea: '',
        languageDirective: languageDirective || '',
      };
      break;

    case 'diagram': {
      const prescribedNodes = widgetOutline.nodes ?? [];
      promptId = PROMPT_IDS.DIAGRAM_CONTENT;
      variables = {
        title: outline.title,
        diagramType: widgetOutline.diagramType || 'flowchart',
        description: outline.description,
        keyPoints: (outline.keyPoints || []).join('\n'),
        nodeCount: widgetOutline.nodeCount ?? prescribedNodes.length,
        prescribedNodes,
        hasNodeCount: typeof widgetOutline.nodeCount === 'number' && widgetOutline.nodeCount > 0,
        hasPrescribedNodes: prescribedNodes.length > 0,
        languageDirective: languageDirective || '',
      };
      break;
    }

    case 'code':
      promptId = PROMPT_IDS.CODE_CONTENT;
      variables = {
        title: outline.title,
        programmingLanguage: widgetOutline.language || 'python',
        description: outline.description,
        keyPoints: (outline.keyPoints || []).join('\n'),
        starterCode: '',
        testCases: '', // AI generates appropriate test cases based on challenge
        hints: '', // AI generates progressive hints based on challenge
        languageDirective: languageDirective || '',
      };
      break;

    case 'game':
      promptId = PROMPT_IDS.GAME_CONTENT;
      variables = {
        title: outline.title,
        gameType: widgetOutline.gameType || 'quiz',
        description: outline.description,
        keyPoints: (outline.keyPoints || []).join('\n'),
        scoring: { correctPoints: 10, speedBonus: 5 },
        languageDirective: languageDirective || '',
      };
      break;

    case 'visualization3d':
      promptId = PROMPT_IDS.VISUALIZATION3D_CONTENT;
      variables = {
        title: outline.title,
        visualizationType: widgetOutline.visualizationType || 'custom',
        description: outline.description,
        keyPoints: (outline.keyPoints || []).join('\n'),
        objects: widgetOutline.objects || [],
        interactions: widgetOutline.interactions || [],
        languageDirective: languageDirective || '',
      };
      break;

    case 'procedural-skill':
      if (!options.allowProceduralSkill) {
        log.warn(`Procedural-skill widget "${outline.title}" is not enabled`);
        return null;
      }
      promptId = PROMPT_IDS.PROCEDURAL_SKILL_CONTENT;
      variables = {
        title: outline.title,
        procedureType: widgetOutline.procedureType || 'custom',
        task: widgetOutline.task || widgetOutline.concept || outline.title,
        description: outline.description,
        keyPoints: (outline.keyPoints || []).join('\n'),
        tools: widgetOutline.tools || [],
        steps: widgetOutline.steps || [],
        successCriteria: widgetOutline.successCriteria || [],
        errorConsequences: widgetOutline.errorConsequences || [],
        languageDirective: languageDirective || '',
      };
      break;

    default:
      log.warn(`Unknown widget type: ${widgetType}`);
      return null;
  }

  const prompts = buildPrompt(promptId, variables);
  if (!prompts) {
    log.error(`Failed to build ${widgetType} prompt for: ${outline.title}`);
    options.onFailure?.({ code: 'prompt-unavailable' });
    return null;
  }

  log.info(`Generating ${widgetType} widget for: ${outline.title}`);

  // Widgets are the scene type most exposed to schema-shape misses (a whole
  // HTML document must come back; a stray fence or prose breaks extraction).
  // Give them the same bounded corrective loop the structured scene types
  // have — one extra parse-informed re-prompt instead of burning the scene.
  const profile = readGenerationProfile();
  // Verification findings are concrete and worth more correction attempts than
  // generic shape/depth misses, so the widget loop honours whichever budget is
  // larger. Parse/syntax retries still benefit from the extra room.
  const maxAttempts = Math.max(profile.contentAttempts, profile.verificationAttempts) + 1;
  let parseFeedback: string | undefined;

  // Remember the cleanest verified artifact instead of returning whatever the
  // last attempt happened to produce. A corrective pass can introduce a new
  // defect while fixing an old one; shipping the best-seen widget prevents a
  // later pass from regressing a lesson that was already closer to correct.
  let best: {
    html: string;
    widgetConfig: WidgetConfig | undefined;
    issues: readonly WidgetVerificationIssue[];
    observations: readonly WidgetObservation[];
  } | null = null;

  const finishWithBest = (): GeneratedInteractiveContent | null => {
    if (!best) return null;
    const findings = best.issues.map((issue) => `[${issue.code}] ${issue.message}`);
    recordSceneDepthSummary(outline.id, {
      reworked: true,
      attempts: maxAttempts,
      findings,
    });
    log.error(
      `Widget claim verification findings kept for "${outline.title}" after ${maxAttempts} attempt(s); keeping the cleanest widget: ${findings.join('; ')}`,
    );
    // A widget that cannot run is not "the cleanest artifact" — degrade to a
    // static reference card instead of shipping dead controls or a probe error.
    const broken = new Set(['script-error', 'inert-preset']);
    if (best.issues.some((issue) => broken.has(issue.code))) {
      log.warn(
        `Degrading "${outline.title}" to a static diagram: interactive controls did not survive verification`,
      );
      return buildStaticWidgetFallback(outline, best.widgetConfig);
    }
    return {
      html: postProcessInteractiveHtml(best.html),
      widgetType,
      widgetConfig: best.widgetConfig,
    };
  };

  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    if (parseFeedback) {
      log.warn(
        `Widget correction pass ${attempt}/${maxAttempts} for "${outline.title}": ${parseFeedback.split('\n')[0]}`,
      );
    }
    const attemptUserPrompt = parseFeedback
      ? `${prompts.user}\n\n## Output Format Correction Required\n\n${parseFeedback}`
      : prompts.user;
    const response = await aiCall(prompts.system, attemptUserPrompt);
    const html = extractHtml(response, log);

    // Reject visually valid but inert widgets whose classic inline JS cannot
    // parse — a format miss the corrective re-prompt can fix.
    const scriptSyntaxFailure = html ? findInteractiveScriptSyntaxFailure(html) : null;
    if (html && scriptSyntaxFailure) {
      log.error(
        `Generated ${widgetType} widget contains invalid inline JavaScript in script #${scriptSyntaxFailure.scriptIndex}: ${scriptSyntaxFailure.message}`,
      );
      if (attempt < maxAttempts) {
        parseFeedback = `Your previous HTML had invalid inline JavaScript in script #${scriptSyntaxFailure.scriptIndex} (${scriptSyntaxFailure.message}). Reply with the complete corrected HTML document.`;
        continue;
      }
      // A verified widget from an earlier pass beats an unparseable final one.
      const fallback = finishWithBest();
      if (fallback) return fallback;
      options.onFailure?.({ code: 'invalid-model-output' });
      return null;
    }

    if (html) {
      // Extract widget config from HTML if present
      const widgetConfig = extractWidgetConfig(html, widgetType);
      let issues: readonly WidgetVerificationIssue[] = [];
      let observations: readonly WidgetObservation[] = [];

      if (widgetType === 'simulation' && options.verifyWidgetClaims) {
        // Verification is opt-in, like quiz verification: hosts pass
        // `createAiWidgetVerifier(aiCall)` when they want the claim check.
        // Deterministic probes run first and the blind verifier is consulted
        // only when the mechanical pass is clean — a minimal or partial widget
        // is never punished for lacking probe hooks the host never asked for.
        const claims = widgetClaims(
          widgetConfig as Record<string, unknown> | undefined,
          widgetOutline?.keyVariables ?? [],
          widgetOutline?.concept,
        );
        const verified = await verifyWidgetArtifact(
          html,
          {
            widgetType,
            title: outline.title,
            description: outline.description ?? '',
            keyPoints: outline.keyPoints ?? [],
            claims,
          },
          options.verifyWidgetClaims,
          log,
        );
        issues = verified.issues;
        observations = verified.context.observations;
      }

      if (issues.length === 0) {
        if (attempt > 1) {
          recordSceneDepthSummary(outline.id, { reworked: true, attempts: attempt, findings: [] });
        }
        return {
          html: postProcessInteractiveHtml(html),
          widgetType,
          widgetConfig,
        };
      }

      if (!best || issues.length < best.issues.length) {
        best = { html, widgetConfig, issues, observations };
      }

      // Spend retries only where they converge: mechanical/probe findings get
      // the full budget, semantic disagreements at most one pass, and a harness
      // gap none at all.
      const allowedAttempts = correctiveBudget(issues, maxAttempts - 1) + 1;
      if (attempt < allowedAttempts) {
        parseFeedback = summarizeWidgetIssues(issues, observations);
        log.warn(
          `Widget claim verification found ${issues.length} issue(s) for "${outline.title}" (attempt ${attempt}/${allowedAttempts}); re-prompting with probe evidence`,
        );
        continue;
      }
      // Attempts exhausted: fall through to the best-artifact return.
    }

    // Only re-prompt for a PARSE miss. A parsed document whose verification
    // findings exhausted their budget must fall through to finishWithBest —
    // otherwise it burns another model call on a format complaint it does not
    // have.
    if (!html && attempt < maxAttempts) {
      parseFeedback =
        'Your previous reply could not be parsed as an HTML document. Reply with ONLY the complete HTML document — start with <!DOCTYPE html>, output no markdown fences, no commentary before or after.';
      continue;
    }
  }

  const fallback = finishWithBest();
  if (fallback) return fallback;

  log.error(`Failed to extract HTML from ${widgetType} response for: ${outline.title}`);
  // Fail open with a static reference rather than dropping the scene. The
  // outline itself is enough to produce a useful, script-free diagram.
  log.warn(`Degrading "${outline.title}" to a static diagram: no usable HTML was generated`);
  return buildStaticWidgetFallback(outline, undefined);
}

/**
 * Extract widget config from embedded JSON in HTML
 */
export function extractWidgetConfig(
  html: string,
  widgetType: WidgetType,
): WidgetConfig | undefined {
  const match = html.match(
    /<script type="application\/json" id="widget-config">([\s\S]*?)<\/script>/,
  );
  if (!match) return undefined;

  try {
    const parsed: unknown = JSON.parse(match[1]);
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return undefined;

    const config = parsed as Record<string, unknown>;
    return (isWidgetType(config.type) ? config : { ...config, type: widgetType }) as WidgetConfig;
  } catch {
    return undefined;
  }
}

/**
 * Extract an inventory of interactable elements from the generated widget HTML,
 * so the interactive-actions prompt can pick real selectors instead of guessing
 * by convention. Returns an empty string when no elements are found.
 */
export function extractInteractiveElements(html: string): string {
  if (!html) return '';

  // Collect class names declared in the page's own <style> blocks so we can
  // keep semantic hooks (e.g. `.grid-cell`, `.fill-blank`) even when their
  // names collide with Tailwind category prefixes. Do this BEFORE stripping.
  const styledClasses = collectStyledClassNames(html);

  // Strip <script> / <style> / HTML comments so we don't inventory JS
  // variables, CSS rules, or commented-out markup. Also drop everything from
  // the first UNMATCHED `<script` open — a truncated generation would
  // otherwise expose ids and classes buried in `innerHTML` template strings.
  let dom = html
    .replace(/<script\b[\s\S]*?<\/script>/gi, '')
    .replace(/<style\b[\s\S]*?<\/style>/gi, '')
    .replace(/<!--[\s\S]*?-->/g, '');
  const unterminatedScript = dom.search(/<script\b/i);
  if (unterminatedScript !== -1) {
    dom = dom.substring(0, unterminatedScript);
  }

  // Match an opening tag with its attribute string. The attribute part accepts
  // quoted values whose contents may include '>' — a naive `[^>]*` would
  // truncate `<button aria-label="go >>">` at the first '>' inside the label
  // and drop the trailing attributes.
  const tagRegex =
    /<([a-zA-Z][a-zA-Z0-9-]*)((?:\s+[a-zA-Z_:][\w:-]*(?:\s*=\s*(?:"[^"]*"|'[^']*'|[^\s"'<>`=]+))?)*)\s*\/?>/g;
  const seenIds = new Set<string>();
  const seenClasses = new Set<string>();
  const seenDataAttrs = new Set<string>();
  const idLines: string[] = [];
  const classLines: string[] = [];
  const dataAttrLines: string[] = [];
  const MAX_IDS = 60;
  const MAX_CLASSES = 30;
  const MAX_DATA_ATTRS = 30;

  for (const match of dom.matchAll(tagRegex)) {
    const tag = match[1].toLowerCase();
    if (tag === 'br' || tag === 'meta' || tag === 'link') continue;
    const attrs = parseAttrs(match[2] || '');

    const id = attrs.id;
    const classAttr = attrs.class;
    const ariaLabel = attrs['aria-label'];
    const role = attrs.role;
    const dataStepId = attrs['data-step-id'];
    const dataAction = attrs['data-action'];
    const name = attrs.name;
    const typeAttr = attrs.type;

    if (id && !seenIds.has(id) && idLines.length < MAX_IDS) {
      seenIds.add(id);
      const parts: string[] = [
        `#${id}`,
        `<${tag}${typeAttr ? ` type=${cleanAttrValue(typeAttr)}` : ''}>`,
      ];
      if (classAttr) parts.push(`class="${cleanAttrValue(classAttr)}"`);
      if (role) parts.push(`role=${cleanAttrValue(role)}`);
      if (ariaLabel) parts.push(`aria-label="${cleanAttrValue(ariaLabel)}"`);
      if (dataStepId) parts.push(`data-step-id="${cleanAttrValue(dataStepId)}"`);
      if (dataAction) parts.push(`data-action="${cleanAttrValue(dataAction)}"`);
      if (name) parts.push(`name=${cleanAttrValue(name)}`);
      idLines.push(parts.join(' '));
    }

    // Surface stable data-attribute selectors even when the element has no id.
    // The interactive-actions system prompt tells the model to prefer targets
    // like `[data-step-id="step-1"]` for procedural-skill widgets, whose step
    // rows typically carry only the data attribute — without this section,
    // id-less rows would be invisible to the inventory-first rule.
    if (!id) {
      for (const [attrName, attrValue] of [
        ['data-step-id', dataStepId],
        ['data-action', dataAction],
      ] as const) {
        if (!attrValue) continue;
        const cleaned = cleanAttrValue(attrValue);
        const key = `${attrName}=${cleaned}`;
        if (seenDataAttrs.has(key)) continue;
        if (dataAttrLines.length >= MAX_DATA_ATTRS) break;
        seenDataAttrs.add(key);
        dataAttrLines.push(`[${attrName}="${cleaned}"] <${tag}>`);
      }
    }

    if (classAttr) {
      for (const cls of classAttr.split(/\s+/).filter(Boolean)) {
        if (!styledClasses.has(cls) && isUtilityClass(cls)) continue;
        if (!seenClasses.has(cls) && classLines.length < MAX_CLASSES) {
          seenClasses.add(cls);
          classLines.push(`.${cls} <${tag}>`);
        }
      }
    }
  }

  const sections: string[] = [];
  if (idLines.length) sections.push(`Elements with id:\n${idLines.join('\n')}`);
  if (dataAttrLines.length) sections.push(`Stable data attributes:\n${dataAttrLines.join('\n')}`);
  if (classLines.length) sections.push(`Notable classes:\n${classLines.join('\n')}`);
  return sections.join('\n\n');
}

/**
 * Whitespace-collapse an attribute value and cap its length. Quoted attribute
 * values may span newlines and be interpolated verbatim into the prompt, so
 * an odd or hostile aria-label could otherwise forge extra inventory lines
 * or fake prompt sections.
 */
const MAX_ATTR_VALUE_CHARS = 120;
function cleanAttrValue(value: string): string {
  const collapsed = value.replace(/\s+/g, ' ').trim();
  return collapsed.length > MAX_ATTR_VALUE_CHARS
    ? collapsed.substring(0, MAX_ATTR_VALUE_CHARS - 1) + '…'
    : collapsed;
}

/**
 * Collect class names that appear in the page's own `<style>` blocks. These
 * are the widget author's own hooks — keep them in the inventory even when
 * their names collide with Tailwind category prefixes (e.g. `.grid-cell` vs
 * `grid-cols-2`, `.text-input` vs `text-lg`).
 */
function collectStyledClassNames(html: string): Set<string> {
  const styled = new Set<string>();
  const styleBlockRegex = /<style\b[^>]*>([\s\S]*?)<\/style>/gi;
  const classNameRegex = /\.([a-zA-Z_][\w-]*)/g;
  for (const block of html.matchAll(styleBlockRegex)) {
    for (const m of block[1].matchAll(classNameRegex)) {
      styled.add(m[1]);
    }
  }
  return styled;
}

/**
 * Parse the attribute string of an opening tag into a name→value map. The
 * outer tag regex already tokenizes attributes correctly (respecting quoted
 * values that contain `>` and other attribute separators); walking that same
 * grammar here means an `aria-label="try name=alpha"` cannot leak a phantom
 * `name=alpha` attribute — which a per-attribute regex over the flat string
 * would fabricate.
 */
const ATTR_TOKEN_REGEX = /([a-zA-Z_:][\w:-]*)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'<>`=]+)))?/g;
function parseAttrs(attrs: string): Record<string, string> {
  const map: Record<string, string> = {};
  for (const m of attrs.matchAll(ATTR_TOKEN_REGEX)) {
    const name = m[1].toLowerCase();
    if (map[name] !== undefined) continue;
    map[name] = m[2] ?? m[3] ?? m[4] ?? '';
  }
  return map;
}

/**
 * Heuristic to skip Tailwind/utility class names so semantic classes survive
 * under the inventory cap. Errs on the side of dropping — if a class name
 * looks like a utility (color/spacing/typography/layout token), don't include
 * it. Semantic hooks whose names collide with utility prefixes (e.g.
 * `.grid-cell`, `.fill-blank`, `.text-input`, `.select-btn`, `.ring-carbon`)
 * are preserved by the caller when the same class is declared in the page's
 * own `<style>` block.
 */
// Common Tailwind category prefixes. Anchored with `-` so we don't match
// e.g. `.flex-container` (semantic) — Tailwind's `flex` is bare, and its
// modifiers are `flex-col`, `flex-1`, `flex-wrap` etc.
const UTILITY_PREFIXES = [
  'p-',
  'px-',
  'py-',
  'pt-',
  'pr-',
  'pb-',
  'pl-',
  'm-',
  'mx-',
  'my-',
  'mt-',
  'mr-',
  'mb-',
  'ml-',
  'w-',
  'h-',
  'min-w-',
  'min-h-',
  'max-w-',
  'max-h-',
  'text-',
  'font-',
  'leading-',
  'tracking-',
  'bg-',
  'border-',
  'ring-',
  'shadow-',
  'opacity-',
  'rounded-',
  'divide-',
  'space-',
  'gap-',
  'grid-',
  'col-',
  'row-',
  'top-',
  'right-',
  'bottom-',
  'left-',
  'inset-',
  'z-',
  'order-',
  'flex-',
  'items-',
  'justify-',
  'content-',
  'self-',
  'place-',
  'overflow-',
  'whitespace-',
  'break-',
  'transition-',
  'duration-',
  'ease-',
  'delay-',
  'animate-',
  'translate-',
  'rotate-',
  'scale-',
  'skew-',
  'origin-',
  'cursor-',
  'select-',
  'pointer-events-',
  'accent-',
  'caret-',
  'fill-',
  'stroke-',
  'aspect-',
];
// Exact single-token Tailwind utilities (no dash).
const UTILITY_EXACT = new Set([
  'flex',
  'grid',
  'block',
  'inline',
  'inline-block',
  'inline-flex',
  'hidden',
  'absolute',
  'relative',
  'fixed',
  'sticky',
  'static',
  'container',
  'italic',
  'underline',
  'uppercase',
  'lowercase',
  'capitalize',
  'truncate',
  'antialiased',
  'subpixel-antialiased',
  'visible',
  'invisible',
  'sr-only',
  'not-sr-only',
]);

function isUtilityClass(cls: string): boolean {
  // Responsive / state prefix (`md:`, `hover:`, `dark:foo`) → always utility.
  if (cls.includes(':')) return true;
  // Arbitrary-value utilities: `w-[240px]`, `text-[10px]`.
  if (cls.includes('[')) return true;
  if (UTILITY_PREFIXES.some((p) => cls.startsWith(p))) return true;
  return UTILITY_EXACT.has(cls);
}

function buildPBLProjectSummary(outline: SceneOutline, project: PBLProject | undefined): string {
  const fallbackTitle = outline.pblConfig?.projectTopic?.trim() || outline.title;
  const fallbackDescription = outline.pblConfig?.projectDescription?.trim() || outline.description;
  const summaryText = (value: unknown): string | undefined =>
    typeof value === 'string' ? value.trim() || undefined : undefined;
  const title = summaryText(project?.title) || fallbackTitle;
  const description = summaryText(project?.description) || fallbackDescription;
  const learningObjective = summaryText(project?.learningObjective);
  const scenarioGoal = summaryText(project?.scenario?.goal);
  const gains = Array.isArray(project?.gains)
    ? project.gains.map(summaryText).filter((gain): gain is string => gain !== undefined)
    : [];
  const milestones = Array.isArray(project?.milestones)
    ? [...project.milestones]
        .map((milestone, index) => ({ milestone, index }))
        .sort((a, b) => {
          const aOrder = typeof a.milestone.order === 'number' ? a.milestone.order : a.index;
          const bOrder = typeof b.milestone.order === 'number' ? b.milestone.order : b.index;
          return aOrder - bOrder;
        })
        .map(({ milestone }) => milestone)
        .map((milestone, index) => summaryText(milestone.title) ?? `Task ${index + 1}`)
    : [];

  return [
    `Project title: ${title}`,
    `Driving goal: ${description}`,
    learningObjective ? `Learning objective: ${learningObjective}` : '',
    scenarioGoal ? `Scenario goal: ${scenarioGoal}` : '',
    gains.length > 0 ? `Learner gains: ${gains.join('; ')}` : '',
    'Milestones:',
    milestones.length > 0
      ? milestones.map((milestone, index) => `${index + 1}. ${milestone}`).join('\n')
      : '(No generated milestones are available; introduce the project topic without inventing any.)',
  ]
    .filter(Boolean)
    .join('\n');
}

/**
 * Step 3.2: Generate Actions based on content and script
 */
/**
 * Generate narration/actions, then apply the same deterministic language gate
 * to the spoken text. A scene whose content is in the course language but
 * whose narration drifted is just as broken for the learner.
 */
export async function generateSceneActions(
  outline: SceneOutline,
  content:
    | GeneratedSlideContent
    | GeneratedQuizContent
    | GeneratedActivityContent
    | GeneratedInteractiveContent
    | GeneratedPBLContent,
  aiCall: AICallFn,
  options: SceneActionsOptions = {},
): Promise<Action[]> {
  const actions = await generateSceneActionsOnce(outline, content, aiCall, options);
  if (actions.length === 0 || !options.languageDirective?.trim()) {
    return actions;
  }

  const log = options.logger ?? noopGenerationLogger;
  const drift = detectLanguageDrift(collectLearnerText(actions), options.languageDirective);
  if (!drift) return actions;

  log.warn(
    `Language drift in narration for "${outline.title}": ${drift.finding}; requesting one corrective rewrite.`,
  );
  const retry = await generateSceneActionsOnce(outline, content, aiCall, {
    ...options,
    languageDirective: `${options.languageDirective.trim()}\n\n${drift.correction}`,
  });
  const final = retry.length > 0 ? retry : actions;
  const remaining =
    retry.length > 0
      ? detectLanguageDrift(collectLearnerText(retry), options.languageDirective)
      : drift;
  if (remaining) {
    recordSceneDepthSummary(outline.id, {
      reworked: true,
      attempts: 2,
      findings: [`narration language drift: ${remaining.finding}`],
    });
    log.warn(
      `Narration language drift remains in "${outline.title}" after one rewrite: ${remaining.finding}`,
    );
  }
  return final;
}

async function generateSceneActionsOnce(
  outline: SceneOutline,
  content:
    | GeneratedSlideContent
    | GeneratedQuizContent
    | GeneratedActivityContent
    | GeneratedInteractiveContent
    | GeneratedPBLContent,
  aiCall: AICallFn,
  options: SceneActionsOptions = {},
): Promise<Action[]> {
  const { ctx, agents, userProfile, languageDirective } = options;
  const log = options.logger ?? noopGenerationLogger;
  const agentsText = formatAgentsForPrompt(agents);

  // Debug: Log content type for interactive scenes
  if (outline.type === 'interactive') {
    const hasHtml = 'html' in content;
    log.info(
      `[Actions Gen] Interactive "${outline.title}": hasHtml=${hasHtml}, widgetType=${hasHtml ? content.widgetType : 'N/A'}`,
    );
  }

  // Slide-like kinds (slide + exercise/derivation/glossary/reading — Phase 2
  // §15.4b) share the slide-action pipeline; the action parser sees 'slide'
  // so slide-only actions (spotlight, laser, whiteboard) are not stripped.
  if (isSlideLikeOutline(outline) && 'elements' in content) {
    // Format element list for AI to select from
    const elementsText = formatElementsForPrompt(content.elements);

    const prompts = buildPrompt(PROMPT_IDS.SLIDE_ACTIONS, {
      title: outline.title,
      keyPoints: (outline.keyPoints || []).map((p, i) => `${i + 1}. ${p}`).join('\n'),
      description: outline.description,
      elements: elementsText,
      courseContext: buildCourseContext(ctx),
      agents: agentsText,
      userProfile: userProfile || '',
      languageDirective: languageDirective || '',
    });

    if (!prompts) {
      return generateDefaultSlideActions(outline, content.elements);
    }

    const response = await aiCall(prompts.system, prompts.user);
    const actions = parseActionsFromStructuredOutput(response, outline.type, undefined, log);

    if (actions.length > 0) {
      // Validate and fill in Action IDs
      return processActions(actions, content.elements, agents, log);
    }

    return generateDefaultSlideActions(outline, content.elements);
  }

  // A code lab is a self-contained practice surface: narration would compete
  // with the editor and the checks. The playback engine dwells on a scene with
  // no actions, so the lab stays playable without a scripted beat.
  if (outline.type === 'activity' && 'kind' in content) {
    return [];
  }

  if (outline.type === 'quiz' && 'questions' in content) {
    // Format question list for AI reference
    const questionsText = formatQuestionsForPrompt(content.questions);

    const prompts = buildPrompt(PROMPT_IDS.QUIZ_ACTIONS, {
      title: outline.title,
      keyPoints: (outline.keyPoints || []).map((p, i) => `${i + 1}. ${p}`).join('\n'),
      description: outline.description,
      questions: questionsText,
      courseContext: buildCourseContext(ctx),
      agents: agentsText,
      languageDirective: languageDirective || '',
    });

    if (!prompts) {
      return generateDefaultQuizActions(outline);
    }

    const response = await aiCall(prompts.system, prompts.user);
    const actions = parseActionsFromStructuredOutput(response, outline.type, undefined, log);

    if (actions.length > 0) {
      return processActions(actions, [], agents, log);
    }

    return generateDefaultQuizActions(outline);
  }

  if (outline.type === 'interactive' && 'html' in content) {
    const config = outline.interactiveConfig;
    const agentsText = formatAgentsForPrompt(agents);
    // Always recompute the inventory from the current html so it matches what
    // the tool actually reads — persisting the field would go stale relative
    // to `postProcessInteractiveHtml` output and to any in-turn html edits.
    const inventory =
      (content.html ? extractInteractiveElements(content.html) : '') ||
      '(no interactive elements detected)';
    const prompts = buildPrompt(PROMPT_IDS.INTERACTIVE_ACTIONS, {
      title: outline.title,
      keyPoints: (outline.keyPoints || []).map((p, i) => `${i + 1}. ${p}`).join('\n'),
      description: outline.description,
      conceptName: config?.conceptName || outline.title,
      designIdea: config?.designIdea || '',
      widgetType: content.widgetType || outline.widgetType || '',
      widgetConfig: JSON.stringify(content.widgetConfig || {}),
      elementInventory: inventory,
      courseContext: buildCourseContext(ctx),
      agents: agentsText,
      languageDirective: languageDirective || '',
    });

    if (!prompts) {
      return generateDefaultInteractiveActions(outline);
    }

    const response = await aiCall(prompts.system, prompts.user);
    const actions = parseActionsFromStructuredOutput(
      response,
      outline.type,
      INTERACTIVE_WIDGET_ACTIONS,
      log,
    );

    if (actions.length > 0) {
      return processActions(actions, [], agents, log);
    }

    return generateDefaultInteractiveActions(outline);
  }

  if (outline.type === 'pbl') {
    const pblConfig = outline.pblConfig;
    const agentsText = formatAgentsForPrompt(agents);
    const projectV2 = (content as Partial<GeneratedPBLContent>).projectV2;
    const prompts = buildPrompt(PROMPT_IDS.PBL_ACTIONS, {
      title: outline.title,
      keyPoints: (outline.keyPoints || []).map((p, i) => `${i + 1}. ${p}`).join('\n'),
      description: outline.description,
      projectTopic: pblConfig?.projectTopic || outline.title,
      projectDescription: pblConfig?.projectDescription || outline.description,
      projectSummary: buildPBLProjectSummary(outline, projectV2),
      courseContext: buildCourseContext(ctx),
      agents: agentsText,
      languageDirective: languageDirective || '',
    });

    if (!prompts) {
      return generateDefaultPBLActions(outline);
    }

    const response = await aiCall(prompts.system, prompts.user);
    const actions = parseActionsFromStructuredOutput(response, outline.type, undefined, log);

    if (actions.length > 0) {
      return processActions(actions, [], agents, log);
    }

    return generateDefaultPBLActions(outline);
  }

  return [];
}

/**
 * Generate default PBL Actions (fallback)
 */
function generateDefaultPBLActions(_outline: SceneOutline): Action[] {
  return [
    {
      id: `action_${nanoid(8)}`,
      type: 'speech',
      title: 'PBL 项目介绍',
      text: '现在让我们开始一个项目式学习活动，了解项目的驱动问题，并在项目工作区中逐步探索和实践。',
    },
  ];
}

/**
 * Format element list for AI to select elementId
 */
function formatElementsForPrompt(elements: PPTElement[]): string {
  return elements
    .map((el) => {
      let summary = '';
      if (el.type === 'text' && 'content' in el) {
        // Extract text content summary (strip HTML tags)
        const textContent = ((el.content as string) || '').replace(/<[^>]*>/g, '').substring(0, 50);
        summary = `Content summary: "${textContent}${textContent.length >= 50 ? '...' : ''}"`;
      } else if (el.type === 'chart' && 'chartType' in el) {
        summary = `Chart type: ${el.chartType}`;
      } else if (el.type === 'image') {
        summary = 'Image element';
      } else if (el.type === 'shape' && 'shapeName' in el) {
        summary = `Shape: ${el.shapeName || 'unknown'}`;
      } else if (el.type === 'latex' && 'latex' in el) {
        summary = `Formula: ${((el.latex as string) || '').substring(0, 30)}`;
      } else {
        summary = `${el.type} element`;
      }
      return `- id: "${el.id}", type: "${el.type}", ${summary}`;
    })
    .join('\n');
}

/**
 * Format question list for AI reference
 */
function formatQuestionsForPrompt(questions: QuizQuestion[]): string {
  return questions
    .map((q, i) => {
      const optionsText = q.options
        ? `Options: ${q.options.map((o) => `${o.value}. ${o.label}`).join(', ')}`
        : '';
      return `Q${i + 1} (${q.type}): ${q.question}\n${optionsText}`;
    })
    .join('\n\n');
}

/**
 * Process and validate Actions
 */
function processActions(
  actions: Action[],
  elements: PPTElement[],
  agents?: AgentInfo[],
  log: GenerationLogger = noopGenerationLogger,
): Action[] {
  const elementIds = new Set(elements.map((el) => el.id));
  const agentIds = new Set(agents?.map((a) => a.id) || []);
  const studentAgents = agents?.filter((a) => a.role === 'student') || [];
  const nonTeacherAgents = agents?.filter((a) => a.role !== 'teacher') || [];

  return actions.map((action) => {
    // Ensure each action has an ID
    const processedAction: Action = {
      ...action,
      id: action.id || `action_${nanoid(8)}`,
    };

    // Validate spotlight elementId
    if (processedAction.type === 'spotlight') {
      const spotlightAction = processedAction;
      if (!spotlightAction.elementId || !elementIds.has(spotlightAction.elementId)) {
        // If elementId is invalid, try selecting the first element
        if (elements.length > 0) {
          spotlightAction.elementId = elements[0].id;
          log.warn(
            `Invalid elementId, falling back to first element: ${spotlightAction.elementId}`,
          );
        }
      }
    }

    // Validate/fill discussion agentId
    if (processedAction.type === 'discussion' && agents && agents.length > 0) {
      if (processedAction.agentId && agentIds.has(processedAction.agentId)) {
        // agentId valid — keep it
      } else {
        // agentId missing or invalid — pick a random student, or non-teacher, or skip
        const pool = studentAgents.length > 0 ? studentAgents : nonTeacherAgents;
        if (pool.length > 0) {
          const picked = pool[Math.floor(Math.random() * pool.length)];
          log.warn(
            `Discussion agentId "${processedAction.agentId || '(none)'}" invalid, assigned: ${picked.id} (${picked.name})`,
          );
          processedAction.agentId = picked.id;
        }
      }
    }

    return processedAction;
  });
}

/**
 * Generate default slide Actions (fallback)
 */
function generateDefaultSlideActions(outline: SceneOutline, elements: PPTElement[]): Action[] {
  const actions: Action[] = [];

  // Add spotlight for text elements
  const textElements = elements.filter((el) => el.type === 'text');
  if (textElements.length > 0) {
    actions.push({
      id: `action_${nanoid(8)}`,
      type: 'spotlight',
      title: '聚焦重点',
      elementId: textElements[0].id,
    });
  }

  // Add opening speech based on key points
  const speechText = outline.keyPoints?.length
    ? outline.keyPoints.join('。') + '。'
    : outline.description || outline.title;
  actions.push({
    id: `action_${nanoid(8)}`,
    type: 'speech',
    title: '场景讲解',
    text: speechText,
  });

  return actions;
}

/**
 * Generate default quiz Actions (fallback)
 */
function generateDefaultQuizActions(_outline: SceneOutline): Action[] {
  return [
    {
      id: `action_${nanoid(8)}`,
      type: 'speech',
      title: '测验引导',
      text: '现在让我们来做一个小测验，检验一下学习成果。',
    },
  ];
}

/**
 * Generate default interactive Actions (fallback)
 */
function generateDefaultInteractiveActions(_outline: SceneOutline): Action[] {
  return [
    {
      id: `action_${nanoid(8)}`,
      type: 'speech',
      title: '交互引导',
      text: '现在让我们通过交互式可视化来探索这个概念。请尝试操作页面中的元素，观察变化。',
    },
  ];
}
