import { apiError, apiSuccess } from '@/lib/server/api-response';
import { validateAppScene, validateAppStage } from '@/lib/document-store/validators';
import { isMaintenanceUnauthorized } from '@/lib/server/maintenance-auth';
import { reflowSceneRows } from '@/lib/maintenance/split-overloaded-scene';
import { callLLM } from '@/lib/ai/llm';
import { resolveModelFromRequest } from '@/lib/server/resolve-model';
import { stripSourceProvenance } from '@openmaic/generation';
import { validateSlidePlacement } from '@openmaic/dsl';

export const runtime = 'nodejs';

const SYSTEM_PROMPT = [
  'You shorten oversized learner-facing slide text without losing the facts that teach the point.',
  'Each rewritten row must be at most 180 plain-text characters — about two lines. Cut hard to that budget: keep the essential facts, numbers and definition, drop all repetition, background and filler.',
  'Preserve simple HTML tags (<p>, <strong>, <br>, <ul>, <li>) and the same language as the input.',
  'Return STRICT JSON only: {"rewrites":[{"id":"element-id","content":"<p>shortened text</p>"}]}.',
  'Never invent citations, add [source ...] markers, or include prose outside the JSON.',
].join('\n');

const WALL_CHARS = 320;
const WALL_HEIGHT = 150;

type Canvas = {
  viewportSize?: number;
  viewportRatio?: number;
  elements: Array<Record<string, unknown>>;
};

function plainText(html: string): string {
  return html.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();
}

/** Rough renderer-height estimate for a shortened HTML row. */
function estimateHeight(element: Record<string, unknown>, plain: string): number {
  const width = Number(element.width) || 880;
  const fontSize =
    Number(String(element.content ?? '').match(/font-size:\s*(\d+)px/i)?.[1] ?? 14) || 14;
  const charsPerLine = Math.max(24, Math.floor(width / (fontSize * 0.55)));
  const lines = Math.max(1, Math.ceil(plain.length / charsPerLine));
  return Math.round(lines * fontSize * 1.45 + 12);
}

function textOcclusions(scene: Record<string, unknown>): number {
  const canvas = (scene.content as { canvas?: Canvas } | undefined)?.canvas;
  if (!canvas || !Array.isArray(canvas.elements)) return 0;
  let findings;
  try {
    findings = validateSlidePlacement({
      viewportSize: canvas.viewportSize,
      viewportRatio: canvas.viewportRatio,
      elements: canvas.elements,
    } as never);
  } catch {
    return 0;
  }
  const types = new Map(canvas.elements.map((element) => [String(element.id), element.type]));
  return findings.filter(
    (finding) =>
      finding.severity === 'error' &&
      types.get(String((finding as { elementId?: string }).elementId)) === 'text' &&
      types.get(String((finding as { otherElementId?: string }).otherElementId)) === 'text',
  ).length;
}

export async function POST(request: Request): Promise<Response> {
  if (isMaintenanceUnauthorized(request)) return apiError('UNAUTHENTICATED', 401, 'Unauthorized');
  const body = (await request.json().catch(() => ({}))) as {
    courseId?: string;
    sceneIds?: string[];
    dryRun?: boolean;
    maxScenes?: number;
  };
  const courseId = body.courseId?.trim() ?? '';
  if (!/^[A-Za-z0-9_-]+$/.test(courseId)) {
    return apiError('INVALID_REQUEST', 400, 'A valid courseId is required');
  }
  const dir = process.env.PERSISTENCE_DIR;
  if (!dir) return apiError('INVALID_REQUEST', 400, 'Only the file-backed store is supported');
  const limit = Math.min(50, Math.max(1, Math.floor(Number(body.maxScenes) || 12)));

  try {
    const { JsonFileDocumentStore } = await import('@openmaic/storage/server/file-document-store');
    const store = new JsonFileDocumentStore({
      dir,
      validateScene: validateAppScene,
      validateStage: validateAppStage,
    });
    const document = await store.loadDocument(courseId);
    if (!document) return apiError('INVALID_REQUEST', 404, 'Course not found');

    const requested = Array.isArray(body.sceneIds) ? new Set(body.sceneIds.map(String)) : null;
    const targets = (document.scenes as unknown as Array<Record<string, unknown>>)
      .filter((scene) => {
        if (scene.type !== 'slide') return false;
        if (requested) return requested.has(String(scene.id));
        return textOcclusions(scene) > 0;
      })
      .slice(0, limit);

    const { model, thinkingConfig } = await resolveModelFromRequest(
      request as never,
      body as never,
      'scene-verify',
    );
    const rewritten: string[] = [];
    const skipped: string[] = [];
    const failed: string[] = [];
    const details: Array<Record<string, unknown>> = [];

    for (const scene of targets) {
      const canvas = (scene.content as { canvas?: Canvas } | undefined)?.canvas;
      if (!canvas || !Array.isArray(canvas.elements)) {
        skipped.push(String(scene.id));
        continue;
      }
      // Geometry first: stacked rows need no rewriting at all. Only genuine
      // text walls reach the model, so the LLM budget stays bounded.
      const before = textOcclusions(scene);
      const reflowed = reflowSceneRows(scene);
      if (reflowed && textOcclusions(reflowed) < before) {
        if (!body.dryRun) await store.putScene(courseId, reflowed as never);
        rewritten.push(String(scene.id));
        details.push({ id: String(scene.id), mode: 'reflow', before, after: textOcclusions(reflowed) });
        continue;
      }

      const walls = canvas.elements.filter(
        (element) =>
          element.type === 'text' &&
          typeof element.content === 'string' &&
          (plainText(String(element.content)).length > WALL_CHARS ||
            Number(element.height) > WALL_HEIGHT),
      );
      if (walls.length === 0) {
        skipped.push(String(scene.id));
        continue;
      }

      try {
        const payload = JSON.stringify({
          rows: walls.map((element) => ({
            id: String(element.id),
            text: plainText(String(element.content)).slice(0, 4000),
          })),
        });
        const result = await callLLM(
          {
            model,
            system: SYSTEM_PROMPT,
            prompt: `Shorten these slide rows:\n${payload}`,
            maxOutputTokens: 1600,
            maxRetries: 0,
          } as never,
          'scene-verify',
          undefined,
          thinkingConfig ?? undefined,
        );
        const text = String(result.text ?? '');
        const parsed = JSON.parse(
          text.slice(Math.max(0, text.indexOf('{')), Math.max(0, text.lastIndexOf('}')) + 1),
        ) as { rewrites?: Array<{ id?: string; content?: string }> };
        const byId = new Map(
          (Array.isArray(parsed.rewrites) ? parsed.rewrites : [])
            .filter((entry) => typeof entry.id === 'string' && typeof entry.content === 'string')
            .map((entry) => [String(entry.id), String(entry.content)]),
        );
        if (byId.size === 0) {
          skipped.push(String(scene.id));
          continue;
        }

        const candidate = JSON.parse(JSON.stringify(scene)) as Record<string, unknown>;
        const candidateCanvas = (candidate.content as { canvas: Canvas }).canvas;
        for (const element of candidateCanvas.elements) {
          const replacement = byId.get(String(element.id));
          if (!replacement || element.type !== 'text') continue;
          const cleaned = { content: replacement };
          stripSourceProvenance(cleaned);
          const plain = plainText(String(cleaned.content));
          if (!plain || plain.length > 220 || plain.length >= plainText(String(element.content)).length) {
            continue;
          }
          element.content = cleaned.content;
          element.height = estimateHeight(element, plain);
        }
        const packed = reflowSceneRows(candidate) ?? candidate;
        const after = textOcclusions(packed);
        const chars = (canvasScene: Record<string, unknown>): number =>
          ((((canvasScene.content as { canvas?: Canvas } | undefined)?.canvas?.elements ?? []) as Array<
            Record<string, unknown>
          >)
            .filter((element) => element.type === 'text')
            .reduce((sum, element) => sum + plainText(String(element.content ?? '')).length, 0));
        details.push({
          id: String(scene.id),
          mode: 'rewrite',
          walls: walls.length,
          before,
          after,
          charsBefore: chars(scene),
          charsAfter: chars(packed),
          heightBefore: canvas.elements
            .filter((element) => element.type === 'text')
            .reduce((sum, element) => sum + Number(element.height || 0), 0),
          heightAfter: ((packed.content as { canvas: Canvas }).canvas.elements || [])
            .filter((element) => element.type === 'text')
            .reduce((sum, element) => sum + Number(element.height || 0), 0),
        });
        if (after >= before) {
          skipped.push(String(scene.id));
          continue;
        }
        if (!body.dryRun) await store.putScene(courseId, packed as never);
        rewritten.push(String(scene.id));
      } catch {
        failed.push(String(scene.id));
      }
    }

    return apiSuccess({
      courseId,
      dryRun: body.dryRun === true,
      candidates: targets.length,
      rewritten: rewritten.length,
      skipped: skipped.length,
      failed: failed.length,
      rewrittenIds: rewritten,
      details,
    });
  } catch (error) {
    return apiError(
      'INTERNAL_ERROR',
      500,
      'Wall rewriting failed',
      error instanceof Error ? error.message : String(error),
    );
  }
}
