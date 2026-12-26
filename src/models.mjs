import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export const EFFORT_ORDER = ['low', 'medium', 'high', 'xhigh', 'max', 'ultra'];
export const AUTO_EFFORT = 'auto';

export function getDefaultCodexHome() {
  return process.env.CODEX_HOME || path.join(os.homedir(), '.codex');
}

export function getDefaultModelsCachePath() {
  return path.join(getDefaultCodexHome(), 'models_cache.json');
}

/**
 * Extract major/minor version numbers from a model slug.
 * Examples:
 * - "gpt-6.2-sol"   -> { hasVersion: true, major: 6, minor: 2 }
 * - "gpt-6.1-terra" -> { hasVersion: true, major: 6, minor: 1 }
 * - "gpt-6-astra"   -> { hasVersion: true, major: 6, minor: 0 }
 * - "gpt-5.6-luna"  -> { hasVersion: true, major: 5, minor: 6 }
 * - "gpt-reserve"   -> { hasVersion: false, major: -1, minor: -1 }
 */
export function parseModelVersion(slug) {
  const s = String(slug || '').trim().toLowerCase();
  const gptMatch = s.match(/^gpt-(\d+)(?:\.(\d+))?(?=[-_]|$)/);
  if (gptMatch) {
    return {
      hasVersion: true,
      major: Number.parseInt(gptMatch[1], 10),
      minor: gptMatch[2] !== undefined ? Number.parseInt(gptMatch[2], 10) : 0,
    };
  }
  const genericMatch = s.match(/(?:^|[-_])(?:o|v)?(\d+)(?:\.(\d+))?(?=[-_]|$)/);
  if (genericMatch) {
    return {
      hasVersion: true,
      major: Number.parseInt(genericMatch[1], 10),
      minor: genericMatch[2] !== undefined ? Number.parseInt(genericMatch[2], 10) : 0,
    };
  }
  return { hasVersion: false, major: -1, minor: -1 };
}

/**
 * Sort comparator:
 * 1. Versioned models before unversioned
 * 2. Major version DESC
 * 3. Minor version DESC
 * 4. Official priority ASC
 * 5. Slug ASC
 */
export function compareModelsNewestFirst(a, b) {
  const va = a.version || parseModelVersion(a.slug);
  const vb = b.version || parseModelVersion(b.slug);

  if (va.hasVersion !== vb.hasVersion) {
    return va.hasVersion ? -1 : 1;
  }
  if (va.major !== vb.major) {
    return vb.major - va.major;
  }
  if (va.minor !== vb.minor) {
    return vb.minor - va.minor;
  }
  const pa = typeof a.priority === 'number' ? a.priority : 999;
  const pb = typeof b.priority === 'number' ? b.priority : 999;
  if (pa !== pb) {
    return pa - pb;
  }
  return String(a.slug || '').localeCompare(String(b.slug || ''));
}

export function deriveModelGroup(slug, visibility = 'list') {
  return visibility === 'hide' ? 'Hidden / Special' : 'Codex';
}

function normalizeModel(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return null;
  }
  const slug =
    typeof raw.slug === 'string'
      ? raw.slug.trim()
      : typeof raw.slug === 'number' && Number.isFinite(raw.slug)
        ? String(raw.slug).trim()
        : '';
  if (!slug) {
    return null;
  }
  const displayName = (
    typeof raw.display_name === 'string' && raw.display_name.trim()
      ? raw.display_name
      : slug
  ).trim();
  const visibility = raw.visibility === 'hide' ? 'hide' : 'list';
  const version = parseModelVersion(slug);
  const supportedReasoningLevels = Array.isArray(raw.supported_reasoning_levels)
    ? raw.supported_reasoning_levels
        .filter((r) => r && typeof r === 'object' && !Array.isArray(r))
        .map((r) => ({
          effort:
            typeof r.effort === 'string' ? r.effort.trim().toLowerCase() : '',
          description:
            typeof r.description === 'string' ? r.description.trim() : '',
        }))
        .filter((r) => r.effort)
    : [];

  const defaultReasoningLevel = (
    typeof raw.default_reasoning_level === 'string' &&
    raw.default_reasoning_level.trim()
      ? raw.default_reasoning_level
      : supportedReasoningLevels[0]?.effort || 'medium'
  )
    .trim()
    .toLowerCase();

  const serviceTiers = Array.isArray(raw.service_tiers)
    ? raw.service_tiers
        .filter((t) => t && typeof t === 'object' && !Array.isArray(t))
        .map((t) => {
          const id = typeof t.id === 'string' ? t.id.trim() : '';
          const name =
            typeof t.name === 'string' && t.name.trim() ? t.name.trim() : id;
          return {
            id,
            name,
            description:
              typeof t.description === 'string' ? t.description.trim() : '',
          };
        })
        .filter((t) => t.id)
    : [];

  return {
    slug,
    displayName,
    description:
      typeof raw.description === 'string' ? raw.description.trim() : '',
    visibility,
    priority:
      typeof raw.priority === 'number' && Number.isFinite(raw.priority)
        ? raw.priority
        : 999,
    version,
    group: deriveModelGroup(slug, visibility),
    defaultReasoningLevel,
    supportedReasoningLevels,
    supportedEfforts: supportedReasoningLevels.map((r) => r.effort),
    serviceTiers,
  };
}

export function loadCodexCatalog({
  cachePath = getDefaultModelsCachePath(),
  includeHidden = false,
} = {}) {
  if (!fs.existsSync(cachePath)) {
    return {
      ok: false,
      cachePath,
      fetchedAt: null,
      clientVersion: null,
      error: `Codex models cache not found at ${cachePath}. Run codex once or sign in via "codex login".`,
      models: [],
      allModels: [],
      groups: [],
    };
  }

  let parsed;
  try {
    parsed = JSON.parse(fs.readFileSync(cachePath, 'utf8'));
  } catch (err) {
    return {
      ok: false,
      cachePath,
      fetchedAt: null,
      clientVersion: null,
      error: `Failed to parse ${cachePath}: ${err.message}`,
      models: [],
      allModels: [],
      groups: [],
    };
  }

  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return {
      ok: false,
      cachePath,
      fetchedAt: null,
      clientVersion: null,
      error: `Invalid models cache format at ${cachePath}: expected a JSON object.`,
      models: [],
      allModels: [],
      groups: [],
    };
  }

  const rawModels = Array.isArray(parsed.models) ? parsed.models : [];
  const normalized = rawModels
    .filter((entry) => entry && typeof entry === 'object' && !Array.isArray(entry))
    .map(normalizeModel)
    .filter((m) => m && m.slug);

  const visibleModels = normalized
    .filter((m) => m.visibility === 'list')
    .sort(compareModelsNewestFirst);
  const hiddenModels = normalized
    .filter((m) => m.visibility === 'hide')
    .sort(compareModelsNewestFirst);

  const allModels = [...visibleModels, ...hiddenModels];
  const models = includeHidden ? allModels : visibleModels;

  const groups = [];
  if (visibleModels.length > 0) {
    groups.push({
      id: 'visible',
      name: 'Codex',
      hidden: false,
      models: visibleModels,
    });
  }
  if (includeHidden && hiddenModels.length > 0) {
    groups.push({
      id: 'hidden',
      name: 'Hidden / Special',
      hidden: true,
      models: hiddenModels,
    });
  }

  return {
    ok: true,
    cachePath,
    fetchedAt: parsed?.fetched_at || null,
    clientVersion: parsed?.client_version || null,
    error: null,
    models,
    allModels,
    groups,
    counts: {
      visible: visibleModels.length,
      hidden: hiddenModels.length,
      total: allModels.length,
    },
  };
}

export function findCodexModel(catalog, query) {
  if (!query || !catalog?.allModels?.length) return null;
  const q = String(query).trim().toLowerCase();
  const normalizedQ = q.replace(/[\s_]+/g, '-');

  return (
    catalog.allModels.find((m) => m.slug.toLowerCase() === q) ||
    catalog.allModels.find((m) => m.displayName.toLowerCase() === q) ||
    catalog.allModels.find((m) => m.slug.toLowerCase() === normalizedQ) ||
    catalog.allModels.find(
      (m) => m.displayName.toLowerCase().replace(/[\s_]+/g, '-') === normalizedQ,
    ) ||
    null
  );
}

export function pickNearestEffort(modelEntry, desiredEffort) {
  const supported = modelEntry?.supportedEfforts || [];
  if (!supported.length) {
    return modelEntry?.defaultReasoningLevel || 'medium';
  }
  const desired = String(desiredEffort || '').trim().toLowerCase();
  if (desired && desired !== AUTO_EFFORT && supported.includes(desired)) {
    return desired;
  }

  const targetIdx = EFFORT_ORDER.indexOf(desired);
  if (targetIdx === -1) {
    return supported.includes(modelEntry.defaultReasoningLevel)
      ? modelEntry.defaultReasoningLevel
      : supported[0];
  }

  let best = supported[0];
  let bestDist = Infinity;
  for (const eff of supported) {
    const idx = EFFORT_ORDER.indexOf(eff);
    const dist = idx === -1 ? 99 : Math.abs(idx - targetIdx);
    if (dist < bestDist) {
      bestDist = dist;
      best = eff;
    }
  }
  return best;
}

export function validateCodexSelection(
  catalog,
  { model, reasoningEffort, serviceTier, allowAutoEffort = false } = {},
) {
  const errors = [];
  const found = findCodexModel(catalog, model);
  if (!found) {
    const available = (catalog?.models || []).map((m) => m.slug).join(', ');
    errors.push(
      `Unknown Codex model "${model}". Available local Codex models: ${available || '(none)'}`,
    );
    return { ok: false, errors };
  }

  const resolvedEffort = reasoningEffort
    ? String(reasoningEffort).trim().toLowerCase()
    : found.defaultReasoningLevel;

  if (resolvedEffort === AUTO_EFFORT) {
    if (!allowAutoEffort) {
      errors.push(
        `Reasoning effort "auto" is a settings-only mode and must be resolved to a concrete supported effort before execution. Supported for "${found.slug}": ${found.supportedEfforts.join(', ')}`,
      );
    }
  } else if (
    found.supportedEfforts.length > 0 &&
    !found.supportedEfforts.includes(resolvedEffort)
  ) {
    errors.push(
      `Model "${found.slug}" does not support reasoning effort "${resolvedEffort}". Supported: ${found.supportedEfforts.join(', ')}`,
    );
  }

  let resolvedTier = serviceTier ? String(serviceTier).trim().toLowerCase() : 'default';
  if (resolvedTier === 'standard' || resolvedTier === '') {
    resolvedTier = 'default';
  }
  if (resolvedTier !== 'default' && resolvedTier !== 'off') {
    const tierMatch = found.serviceTiers.find(
      (t) =>
        t.id.toLowerCase() === resolvedTier ||
        t.name.toLowerCase() === resolvedTier,
    );
    if (!tierMatch) {
      const allowed = new Set(['default', 'off', ...found.serviceTiers.map((t) => t.id)]);
      errors.push(
        `Model "${found.slug}" does not support service tier "${serviceTier}". Supported: ${[...allowed].join(', ')}`,
      );
    } else {
      resolvedTier = tierMatch.id;
    }
  }

  if (errors.length > 0) {
    return { ok: false, errors, modelEntry: found };
  }

  return {
    ok: true,
    errors: [],
    modelEntry: found,
    normalized: {
      model: found.slug,
      modelDisplayName: found.displayName,
      modelGroup: found.visibility === 'hide' ? 'Hidden / Special' : 'Codex',
      reasoningEffort: resolvedEffort,
      serviceTier: resolvedTier,
    },
  };
}
