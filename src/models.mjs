import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export const EFFORT_ORDER = ['low', 'medium', 'high', 'xhigh', 'max', 'ultra'];

export function getDefaultCodexHome() {
  return process.env.CODEX_HOME || path.join(os.homedir(), '.codex');
}

export function getDefaultModelsCachePath() {
  return path.join(getDefaultCodexHome(), 'models_cache.json');
}

export function deriveModelGroup(slug, visibility = 'list') {
  const s = String(slug || '').toLowerCase();
  const verMatch = s.match(/^gpt-(\d+(?:\.\d+)?)/);
  if (verMatch) {
    return `GPT-${verMatch[1]}`;
  }
  if (s.startsWith('gpt-')) {
    return visibility === 'hide' ? 'GPT Special' : 'GPT Other';
  }
  if (s.startsWith('o1') || s.startsWith('o3') || s.startsWith('o4')) {
    return 'Reasoning O-Series';
  }
  return 'Codex Special';
}

function normalizeModel(raw) {
  const slug = String(raw.slug || '').trim();
  const displayName = String(raw.display_name || slug).trim();
  const visibility = raw.visibility === 'hide' ? 'hide' : 'list';
  const supportedReasoningLevels = Array.isArray(raw.supported_reasoning_levels)
    ? raw.supported_reasoning_levels
        .map((r) => ({
          effort: String(r?.effort || '').trim().toLowerCase(),
          description: String(r?.description || '').trim(),
        }))
        .filter((r) => r.effort)
    : [];

  const defaultReasoningLevel = String(
    raw.default_reasoning_level ||
      supportedReasoningLevels[0]?.effort ||
      'medium',
  )
    .trim()
    .toLowerCase();

  const serviceTiers = Array.isArray(raw.service_tiers)
    ? raw.service_tiers
        .map((t) => ({
          id: String(t?.id || '').trim(),
          name: String(t?.name || t?.id || '').trim(),
          description: String(t?.description || '').trim(),
        }))
        .filter((t) => t.id)
    : [];

  return {
    slug,
    displayName,
    description: String(raw.description || '').trim(),
    visibility,
    priority: typeof raw.priority === 'number' ? raw.priority : 999,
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

  const rawModels = Array.isArray(parsed?.models) ? parsed.models : [];
  const allModels = rawModels
    .map(normalizeModel)
    .filter((m) => m.slug)
    .sort((a, b) => {
      if (a.visibility !== b.visibility) return a.visibility === 'list' ? -1 : 1;
      return a.priority - b.priority || a.slug.localeCompare(b.slug);
    });

  const models = includeHidden
    ? allModels
    : allModels.filter((m) => m.visibility === 'list');

  const groupMap = new Map();
  for (const m of models) {
    const groupKey = m.visibility === 'hide' ? 'Hidden / Special' : m.group;
    if (!groupMap.has(groupKey)) {
      groupMap.set(groupKey, {
        name: groupKey,
        hidden: m.visibility === 'hide',
        minPriority: m.priority,
        models: [],
      });
    }
    const g = groupMap.get(groupKey);
    g.minPriority = Math.min(g.minPriority, m.priority);
    g.models.push(m);
  }

  const groups = [...groupMap.values()].sort((a, b) => {
    if (a.hidden !== b.hidden) return a.hidden ? 1 : -1;
    return a.minPriority - b.minPriority || a.name.localeCompare(b.name);
  });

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
      visible: allModels.filter((m) => m.visibility === 'list').length,
      hidden: allModels.filter((m) => m.visibility === 'hide').length,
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
  if (desired && supported.includes(desired)) return desired;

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
  { model, reasoningEffort, serviceTier } = {},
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

  let resolvedEffort = reasoningEffort
    ? String(reasoningEffort).trim().toLowerCase()
    : found.defaultReasoningLevel;

  if (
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
  if (resolvedTier !== 'default') {
    const tierMatch = found.serviceTiers.find(
      (t) =>
        t.id.toLowerCase() === resolvedTier ||
        t.name.toLowerCase() === resolvedTier,
    );
    if (!tierMatch) {
      const allowed = ['default', ...found.serviceTiers.map((t) => t.id)];
      errors.push(
        `Model "${found.slug}" does not support service tier "${serviceTier}". Supported: ${allowed.join(', ')}`,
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
      modelGroup: found.visibility === 'hide' ? 'Hidden / Special' : found.group,
      reasoningEffort: resolvedEffort,
      serviceTier: resolvedTier,
    },
  };
}
