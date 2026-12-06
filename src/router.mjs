import {
  AUTO_EFFORT,
  findCodexModel,
  pickNearestEffort,
  validateCodexSelection,
} from './models.mjs';

export const NATIVE_EFFORT_ORDER = Object.freeze(['low', 'medium', 'high', 'extra']);
export const SHELL_EFFORT_VALUES = Object.freeze(['low', 'medium', 'high', 'extra', 'default']);

export const DEFAULT_NATIVE_MODEL_CATALOG = Object.freeze([
  Object.freeze({
    id: 'gemini-4-hydrogen',
    name: 'Gemini 4 Hydrogen',
    efforts: Object.freeze(['low', 'medium', 'high', 'extra']),
    hasEfforts: true,
    baseIdentifier: null,
    variants: Object.freeze({}),
    rawIdentifiers: Object.freeze([]),
  }),
  Object.freeze({
    id: 'gemini-4-neon',
    name: 'Gemini 4 Neon',
    efforts: Object.freeze(['low', 'medium', 'high', 'extra']),
    hasEfforts: true,
    baseIdentifier: null,
    variants: Object.freeze({}),
    rawIdentifiers: Object.freeze([]),
  }),
  Object.freeze({
    id: 'gemini-4-carbon',
    name: 'Gemini 4 Carbon',
    efforts: Object.freeze(['low', 'medium', 'high']),
    hasEfforts: true,
    baseIdentifier: null,
    variants: Object.freeze({}),
    rawIdentifiers: Object.freeze([]),
  }),
  Object.freeze({
    id: 'claude-sonnet-5-5-thinking',
    name: 'Claude Sonnet 5.5 (thinking)',
    efforts: Object.freeze([]),
    hasEfforts: false,
    baseIdentifier: 'Claude Sonnet 5.5 (thinking)',
    variants: Object.freeze({}),
    rawIdentifiers: Object.freeze([]),
  }),
  Object.freeze({
    id: 'claude-opus-5-5-thinking',
    name: 'Claude Opus 5.5 (thinking)',
    efforts: Object.freeze([]),
    hasEfforts: false,
    baseIdentifier: 'Claude Opus 5.5 (thinking)',
    variants: Object.freeze({}),
    rawIdentifiers: Object.freeze([]),
  }),
]);

const KNOWN_NATIVE_DISPLAY_NAMES = new Map([
  ...DEFAULT_NATIVE_MODEL_CATALOG.map((m) => [m.id, m.name]),
  ['claude-sonnet-5-5', 'Claude Sonnet 5.5'],
  ['claude-opus-5-5', 'Claude Opus 5.5'],
]);

export const DEFAULT_SETTINGS = Object.freeze({
  defaultApprovalMode: 'confirm', // 'confirm' (wait for user) | 'auto'
  modelSelectionMode: 'global_fixed', // 'global_fixed' (lock to global default) | 'agent_auto'
  defaultCodexModel: 'gpt-6.2-sol',
  defaultCodexEffort: 'high', // concrete effort or 'auto' (Agent Auto effort)
  defaultCodexServiceTier: 'default',
  agentAllowedModels: [], // empty = all visible models; non-empty = explicit slug[] whitelist for agent_auto
  agentModelEfforts: {}, // slug -> 'auto' (by task difficulty) | concrete effort (hard-locked for that model in agent_auto)
  defaultShellModel: 'Gemini 4 Hydrogen',
  defaultShellEffort: 'low', // 'low' | 'medium' | 'high' | 'extra' | 'default'
  locale: 'zh-CN', // 'zh-CN' | 'en'
  permissionProfile: 'turbo',
  showHiddenModels: false,
  roleOverrides: {},
  nativeModelsSnapshot: [],
});

export function normalizeSlugList(list) {
  if (!Array.isArray(list)) return [];
  const seen = new Set();
  const out = [];
  for (const raw of list) {
    const clean = String(raw || '').trim();
    if (clean && !seen.has(clean)) {
      seen.add(clean);
      out.push(clean);
    }
  }
  return out;
}

export function normalizeAgentModelEfforts(rawMap) {
  if (!rawMap || typeof rawMap !== 'object' || Array.isArray(rawMap)) return {};
  const out = {};
  for (const [slug, eff] of Object.entries(rawMap)) {
    const cleanSlug = String(slug || '').trim();
    const cleanEff = String(eff || '').trim().toLowerCase();
    if (cleanSlug && cleanEff) {
      out[cleanSlug] = cleanEff;
    }
  }
  return out;
}

export function resolveEffortForAgentModel(
  modelEntry,
  { role = 'coder', complexity = 'medium', requestedEffort = '', settings = DEFAULT_SETTINGS } = {},
) {
  const configured = String(
    settings?.agentModelEfforts?.[modelEntry?.slug] || AUTO_EFFORT,
  )
    .trim()
    .toLowerCase();

  if (configured && configured !== AUTO_EFFORT) {
    const locked = pickNearestEffort(modelEntry, configured);
    return { effort: locked, locked: true };
  }

  const req = String(requestedEffort || '').trim().toLowerCase();
  const dynamic =
    req && req !== AUTO_EFFORT
      ? pickNearestEffort(modelEntry, req)
      : pickEffortForRole(modelEntry, { role, complexity });
  return { effort: dynamic, locked: false };
}

/**
 * Compute the active Codex candidate pool for agent_auto mode.
 * - If settings.agentAllowedModels is non-empty, keep valid models matching those slugs
 *   (ordered by catalog newest-first order).
 * - If settings.agentAllowedModels is empty (or none exist in cache), fall back to all visible models.
 */
export function resolveAgentAllowedPool(catalog, settings = DEFAULT_SETTINGS) {
  const allModels =
    Array.isArray(catalog?.allModels) && catalog.allModels.length > 0
      ? catalog.allModels
      : Array.isArray(catalog?.models)
        ? catalog.models
        : [];
  const visible = allModels.filter((m) => m.visibility === 'list');
  const defaultPool = visible.length ? visible : allModels;
  const configured = normalizeSlugList(settings?.agentAllowedModels);

  if (configured.length > 0 && allModels.length > 0) {
    const matchedSlugs = new Set();
    for (const raw of configured) {
      const entry = findCodexModel(catalog, raw);
      if (entry) matchedSlugs.add(entry.slug);
    }
    const orderedAllowed = allModels.filter((m) => matchedSlugs.has(m.slug));
    if (orderedAllowed.length > 0) {
      return {
        isCustom: true,
        models: orderedAllowed,
        slugs: orderedAllowed.map((m) => m.slug),
      };
    }
  }

  return {
    isCustom: false,
    models: defaultPool,
    slugs: defaultPool.map((m) => m.slug),
  };
}

export function normalizeShellEffort(raw, fallback = DEFAULT_SETTINGS.defaultShellEffort) {
  const s = String(raw || '').trim().toLowerCase();
  if (!s) return fallback;
  if (s === 'low') return 'low';
  if (s === 'medium' || s === 'med') return 'medium';
  if (s === 'high') return 'high';
  if (s === 'extra' || s === 'xhigh' || s === 'extra high' || s === 'extra-high' || s === 'extra_high') {
    return 'extra';
  }
  if (s === 'default') return 'default';
  return fallback;
}

function canonicalizeNativeEffortToken(token) {
  const s = String(token || '').trim().toLowerCase();
  if (s === 'low') return 'low';
  if (s === 'medium' || s === 'med') return 'medium';
  if (s === 'high') return 'high';
  if (s === 'extra' || s === 'xhigh' || /^extra[\s_-]*high$/.test(s)) {
    return 'extra';
  }
  return null;
}

export function normalizeNativeBaseKey(name) {
  return String(name || '')
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
}

function isHumanReadableNativeName(name) {
  return /[A-Z]/.test(name) || /\s/.test(name);
}

function extractRawNativeString(entry) {
  if (typeof entry === 'string') return entry.trim();
  if (entry && typeof entry === 'object') {
    return String(entry.displayName || entry.name || entry.id || '').trim();
  }
  return '';
}

export function parseNativeModelEntry(raw) {
  const clean = extractRawNativeString(raw);
  if (!clean) return null;

  let rawBase = clean;
  let effort = null;

  // 1. Parenthesized effort suffix: "Gemini 4 Hydrogen (Low)", "Gemini 4 Neon (Extra High)"
  const parenMatch = clean.match(
    /^(.*?)\s*\((low|medium|med|high|extra[\s_-]*high|extra|xhigh)\)\s*$/i,
  );
  if (parenMatch && parenMatch[1].trim()) {
    rawBase = parenMatch[1].trim();
    effort = canonicalizeNativeEffortToken(parenMatch[2]);
  } else {
    // 2. Delimiter-separated suffix: "gemini-4-hydrogen-low", "gemini-4-neon-xhigh", "Gemini 4 Hydrogen High"
    const delimMatch = clean.match(
      /^(.*?)(?:[-_]+|\s+)(low|medium|high|extra[-_\s]?high|xhigh|extra)$/i,
    );
    if (delimMatch && delimMatch[1].trim()) {
      rawBase = delimMatch[1].trim();
      effort = canonicalizeNativeEffortToken(delimMatch[2]);
    }
  }

  const id = normalizeNativeBaseKey(rawBase);
  if (!id) return null;

  return {
    raw: clean,
    id,
    rawBase,
    effort,
  };
}

function aggregateLiveNativeModels(nativeModels) {
  const list = Array.isArray(nativeModels) ? nativeModels : [];
  const groups = [];
  const byId = new Map();

  for (const item of list) {
    const parsed = parseNativeModelEntry(item);
    if (!parsed) continue;

    let group = byId.get(parsed.id);
    if (!group) {
      const initialName = isHumanReadableNativeName(parsed.rawBase)
        ? parsed.rawBase
        : KNOWN_NATIVE_DISPLAY_NAMES.get(parsed.id) || parsed.rawBase;
      group = {
        id: parsed.id,
        name: initialName,
        _hasHumanName: isHumanReadableNativeName(parsed.rawBase),
        efforts: [],
        hasEfforts: false,
        baseIdentifier: null,
        variants: {},
        rawIdentifiers: [],
      };
      byId.set(parsed.id, group);
      groups.push(group);
    } else if (!group._hasHumanName && isHumanReadableNativeName(parsed.rawBase)) {
      group.name = parsed.rawBase;
      group._hasHumanName = true;
    }

    if (!group.rawIdentifiers.includes(parsed.raw)) {
      group.rawIdentifiers.push(parsed.raw);
    }

    if (parsed.effort) {
      if (!group.variants[parsed.effort]) {
        group.variants[parsed.effort] = parsed.raw;
      }
      if (!group.efforts.includes(parsed.effort)) {
        group.efforts.push(parsed.effort);
      }
    } else if (!group.baseIdentifier) {
      group.baseIdentifier = parsed.raw;
    }
  }

  for (const g of groups) {
    g.efforts.sort(
      (a, b) => NATIVE_EFFORT_ORDER.indexOf(a) - NATIVE_EFFORT_ORDER.indexOf(b),
    );
    g.hasEfforts = g.efforts.length > 0;
    delete g._hasHumanName;
  }

  return { groups, byId };
}

export function parseNativeModelCatalog(nativeModelsSnapshot) {
  const { groups } = aggregateLiveNativeModels(nativeModelsSnapshot);
  if (groups.length > 0) {
    return {
      source: 'snapshot',
      models: groups,
    };
  }
  return {
    source: 'fallback',
    models: DEFAULT_NATIVE_MODEL_CATALOG.map((m) => ({
      id: m.id,
      name: m.name,
      efforts: [...m.efforts],
      hasEfforts: m.hasEfforts,
      baseIdentifier: m.baseIdentifier,
      variants: { ...m.variants },
      rawIdentifiers: [...m.rawIdentifiers],
    })),
  };
}

export function resolveNativeShellModel(preferredModel, preferredEffort, nativeModels) {
  const prefClean = extractRawNativeString(preferredModel);
  const rawList = (Array.isArray(nativeModels) ? nativeModels : [])
    .map(extractRawNativeString)
    .filter(Boolean);

  if (!prefClean || rawList.length === 0) {
    return null;
  }

  const { byId } = aggregateLiveNativeModels(rawList);
  const prefParsed = parseNativeModelEntry(prefClean);
  if (!prefParsed) return null;

  const explicitEffortRaw = String(preferredEffort || '').trim().toLowerCase();
  let targetEffort = 'default';
  if (explicitEffortRaw === 'default') {
    targetEffort = 'default';
  } else if (explicitEffortRaw) {
    const canon = canonicalizeNativeEffortToken(explicitEffortRaw);
    targetEffort = canon || prefParsed.effort || 'default';
  } else if (prefParsed.effort) {
    targetEffort = prefParsed.effort;
  }

  const entry = byId.get(prefParsed.id);
  if (!entry) {
    const exactMatch = rawList.find(
      (item) => item.toLowerCase() === prefClean.toLowerCase(),
    );
    return exactMatch || null;
  }

  if (targetEffort !== 'default') {
    if (entry.variants[targetEffort]) {
      return entry.variants[targetEffort];
    }
    if (entry.baseIdentifier) {
      return entry.baseIdentifier;
    }
    if (entry.efforts.length > 0) {
      const targetIdx = NATIVE_EFFORT_ORDER.indexOf(targetEffort);
      let bestEffort = entry.efforts[0];
      let bestDist = Infinity;
      for (const eff of entry.efforts) {
        const dist = Math.abs(NATIVE_EFFORT_ORDER.indexOf(eff) - targetIdx);
        if (dist < bestDist) {
          bestDist = dist;
          bestEffort = eff;
        }
      }
      return entry.variants[bestEffort] || null;
    }
    return null;
  }

  if (entry.baseIdentifier) {
    return entry.baseIdentifier;
  }
  if (entry.variants.low) {
    return entry.variants.low;
  }
  if (entry.efforts.length > 0) {
    return entry.variants[entry.efforts[0]] || null;
  }
  return null;
}

const RESERVED_WORKER_NAMES = new Set(['all', 'coordinator']);

export function sanitizeWorkerName(rawName, fallbackIndex = 1) {
  let clean = String(rawName || '')
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, '-')
    .replace(/^-+|-+$/g, '');

  if (!clean || !/^[a-z0-9]/.test(clean)) {
    clean = `worker-${fallbackIndex}`;
  }
  if (
    RESERVED_WORKER_NAMES.has(clean) ||
    clean.startsWith('coordinator-')
  ) {
    clean = `w-${clean}`;
  }
  if (clean.length > 24) {
    clean = clean.slice(0, 24).replace(/[-_]+$/, '') || `worker-${fallbackIndex}`;
  }
  return clean;
}

export function validateWorkerName(name) {
  const s = String(name || '');
  if (!/^[a-z0-9][a-z0-9_-]{0,23}$/.test(s)) {
    return {
      ok: false,
      error: `Invalid worker name "${s}". Must be 1-24 lowercase chars [a-z0-9_-] starting with a letter or digit.`,
    };
  }
  if (RESERVED_WORKER_NAMES.has(s) || s.startsWith('coordinator-')) {
    return {
      ok: false,
      error: `Worker name "${s}" is reserved by native Swarm.`,
    };
  }
  return { ok: true };
}

function findModelByFamilyKeyword(visibleModels, keyword) {
  const kw = keyword.toLowerCase();
  return visibleModels.find((m) => m.slug.toLowerCase().includes(kw)) || null;
}

export function pickEffortForRole(
  modelEntry,
  { role = 'coder', complexity = 'medium', fallbackEffort = 'high' } = {},
) {
  const roleKey = String(role || 'coder').trim().toLowerCase();
  const compKey = String(complexity || 'medium').trim().toLowerCase();
  const safeFallback =
    fallbackEffort && fallbackEffort !== AUTO_EFFORT ? fallbackEffort : 'high';

  let desired = safeFallback;
  if (
    roleKey === 'architect' ||
    roleKey === 'debugger' ||
    roleKey === 'planner' ||
    compKey === 'critical'
  ) {
    desired = compKey === 'critical' ? 'xhigh' : 'high';
  } else if (roleKey === 'verifier' || roleKey === 'reviewer' || roleKey === 'auditor') {
    desired = compKey === 'low' ? 'medium' : 'high';
  } else if (roleKey === 'researcher' || roleKey === 'docs' || roleKey === 'explorer') {
    desired = compKey === 'high' ? 'high' : compKey === 'low' ? 'low' : 'medium';
  } else {
    desired = compKey === 'low' ? 'medium' : compKey === 'critical' ? 'xhigh' : safeFallback;
  }

  return pickNearestEffort(modelEntry, desired);
}

export function pickAutoCodexModel(
  catalog,
  { role = 'coder', complexity = 'medium', settings = DEFAULT_SETTINGS, allowedModels = null } = {},
) {
  const mergedSettings = { ...DEFAULT_SETTINGS, ...(settings || {}) };
  const roleKey = String(role || 'coder').trim().toLowerCase();
  const compKey = String(complexity || 'medium').trim().toLowerCase();

  const allowedInfo = Array.isArray(allowedModels) && allowedModels.length > 0
    ? {
        isCustom: true,
        models: allowedModels,
        slugs: allowedModels.map((m) => m.slug),
      }
    : resolveAgentAllowedPool(catalog, mergedSettings);
  const pool = allowedInfo.models;
  const allowedSlugSet = new Set(allowedInfo.slugs);

  // 1. Honor explicit user role override ONLY if valid and within active allowed pool
  const override = mergedSettings.roleOverrides?.[roleKey];
  if (override && override.provider !== 'native' && override.model) {
    const ovEntry = findCodexModel(catalog, override.model);
    if (ovEntry && (!allowedSlugSet.size || allowedSlugSet.has(ovEntry.slug))) {
      const ovEffort =
        override.reasoningEffort && override.reasoningEffort !== AUTO_EFFORT
          ? pickNearestEffort(ovEntry, override.reasoningEffort)
          : pickEffortForRole(ovEntry, { role: roleKey, complexity: compKey });
      const check = validateCodexSelection(catalog, {
        model: ovEntry.slug,
        reasoningEffort: ovEffort,
        serviceTier: override.serviceTier,
      });
      if (check.ok) {
        return {
          ...check.normalized,
          rationale: `Matched saved role override for "${roleKey}"`,
        };
      }
    }
  }

  if (!pool.length) {
    const fallbackEff =
      mergedSettings.defaultCodexEffort && mergedSettings.defaultCodexEffort !== AUTO_EFFORT
        ? mergedSettings.defaultCodexEffort
        : 'high';
    return {
      model: mergedSettings.defaultCodexModel,
      modelDisplayName: mergedSettings.defaultCodexModel,
      modelGroup: 'Codex',
      reasoningEffort: fallbackEff,
      serviceTier: mergedSettings.defaultCodexServiceTier || 'default',
      rationale: 'Fallback to configured default Codex model (cache empty)',
    };
  }

  const configuredDefault = findCodexModel(catalog, mergedSettings.defaultCodexModel);
  const defaultEntry =
    configuredDefault && allowedSlugSet.has(configuredDefault.slug)
      ? configuredDefault
      : pool[0];
  const astraEntry = findModelByFamilyKeyword(pool, 'astra');
  const terraEntry = findModelByFamilyKeyword(pool, 'terra');
  const lunaEntry = findModelByFamilyKeyword(pool, 'luna');

  let chosen = defaultEntry;
  let rationale = `Default Codex worker preset (${defaultEntry.displayName})`;

  if (
    roleKey === 'architect' ||
    roleKey === 'debugger' ||
    roleKey === 'planner' ||
    compKey === 'critical'
  ) {
    chosen = astraEntry || defaultEntry;
    rationale = `Deep reasoning role (${roleKey}/${compKey}) -> ${chosen.displayName}`;
  } else if (roleKey === 'verifier' || roleKey === 'reviewer' || roleKey === 'auditor') {
    chosen =
      (terraEntry && terraEntry.slug !== defaultEntry.slug ? terraEntry : null) ||
      (astraEntry && astraEntry.slug !== defaultEntry.slug ? astraEntry : null) ||
      defaultEntry;
    rationale = `Cross-model verification (${roleKey}) -> ${chosen.displayName}`;
  } else if (roleKey === 'researcher' || roleKey === 'docs' || roleKey === 'explorer') {
    chosen = compKey === 'high' ? defaultEntry : lunaEntry || defaultEntry;
    rationale = `Fast exploration/docs role (${roleKey}) -> ${chosen.displayName}`;
  } else {
    chosen = defaultEntry;
    rationale = `Primary coding role (${roleKey}/${compKey}) -> ${chosen.displayName}`;
  }

  const { effort: resolvedEffort, locked: effortLocked } =
    resolveEffortForAgentModel(chosen, {
      role: roleKey,
      complexity: compKey,
      settings: mergedSettings,
    });

  return {
    model: chosen.slug,
    modelDisplayName: chosen.displayName,
    modelGroup: chosen.visibility === 'hide' ? 'Hidden / Special' : 'Codex',
    reasoningEffort: resolvedEffort,
    effortLocked,
    serviceTier: mergedSettings.defaultCodexServiceTier || 'default',
    rationale: effortLocked
      ? `${rationale} (fixed effort=${resolvedEffort})`
      : rationale,
  };
}

function resolveServiceTierSafe(modelEntry, desiredTier) {
  const t = String(desiredTier || 'default').trim().toLowerCase();
  if (!t || t === 'default' || t === 'standard') return 'default';
  const match = (modelEntry?.serviceTiers || []).find(
    (x) => x.id.toLowerCase() === t || x.name.toLowerCase() === t,
  );
  return match ? match.id : 'default';
}

export function resolveWorkerDraft(
  catalog,
  draft,
  index,
  settings = DEFAULT_SETTINGS,
  options = {},
) {
  const mergedSettings = { ...DEFAULT_SETTINGS, ...(settings || {}) };
  const respectManualOverride = Boolean(options.respectManualOverride);
  const name = sanitizeWorkerName(draft.name, index + 1);
  const role = String(draft.role || 'coder').trim().toLowerCase();
  const complexity = String(draft.complexity || 'medium').trim().toLowerCase();
  const workspace = ['inherit', 'share', 'branch'].includes(draft.workspace)
    ? draft.workspace
    : role === 'verifier' || role === 'reviewer' || role === 'researcher'
      ? 'inherit'
      : 'share';

  const sandbox =
    draft.sandbox === 'read-only' || draft.sandbox === 'workspace-write'
      ? draft.sandbox
      : workspace === 'inherit' && (role === 'verifier' || role === 'reviewer' || role === 'researcher')
        ? 'read-only'
        : 'workspace-write';

  // Determine provider: explicit provider, or infer codex if model matches codex catalog, else default to codex
  let provider = draft.provider ? String(draft.provider).trim().toLowerCase() : null;
  if (!provider) {
    if (draft.model) {
      provider = findCodexModel(catalog, draft.model) ? 'codex' : 'native';
    } else {
      provider = 'codex';
    }
  }

  if (provider === 'native') {
    return {
      ok: true,
      worker: {
        name,
        role,
        complexity,
        provider: 'native',
        model: draft.model || '(coordinator default)',
        modelDisplayName: draft.model || '(coordinator default)',
        modelGroup: 'Antigravity Native',
        reasoningEffort: draft.reasoningEffort || '',
        serviceTier: 'default',
        shellModel: '',
        workspace,
        sandbox,
        ownedPaths: Array.isArray(draft.ownedPaths) ? draft.ownedPaths : [],
        task: String(draft.task || draft.brief || '').trim(),
        rationale:
          draft.rationale || 'Native Antigravity Swarm worker (direct execution)',
      },
    };
  }

  // HARD SERVER-SIDE LOCK when modelSelectionMode === 'global_fixed' (unless user manually edited in card)
  const selectionMode =
    mergedSettings.modelSelectionMode === 'agent_auto'
      ? 'agent_auto'
      : 'global_fixed';

  if (!respectManualOverride && selectionMode === 'global_fixed') {
    const visible = (catalog?.models || []).filter((m) => m.visibility === 'list');
    const pool = visible.length ? visible : catalog?.allModels || [];
    const lockedEntry =
      findCodexModel(catalog, mergedSettings.defaultCodexModel) || pool[0];

    if (!lockedEntry) {
      return {
        ok: false,
        errors: [
          `Configured global Codex model "${mergedSettings.defaultCodexModel}" not found in local Codex cache.`,
        ],
      };
    }

    const globalEffort = String(mergedSettings.defaultCodexEffort || 'high')
      .trim()
      .toLowerCase();

    let concreteEffort;
    let rationale;
    if (globalEffort === AUTO_EFFORT) {
      // Model is locked to global default, reasoning effort is delegated to agent / role heuristic
      const requestedEffort = String(draft.reasoningEffort || '').trim().toLowerCase();
      concreteEffort =
        requestedEffort && requestedEffort !== AUTO_EFFORT
          ? pickNearestEffort(lockedEntry, requestedEffort)
          : pickEffortForRole(lockedEntry, { role, complexity });
      rationale =
        draft.rationale ||
        `Global locked model (${lockedEntry.displayName}), agent-selected effort (${concreteEffort})`;
    } else {
      // Both model and effort are strictly locked to global default
      concreteEffort = pickNearestEffort(lockedEntry, globalEffort);
      rationale =
        draft.rationale ||
        `Global locked (${lockedEntry.displayName} / ${concreteEffort})`;
    }

    const tier = resolveServiceTierSafe(
      lockedEntry,
      draft.serviceTier || mergedSettings.defaultCodexServiceTier,
    );

    return {
      ok: true,
      worker: {
        name,
        role,
        complexity,
        provider: 'codex',
        model: lockedEntry.slug,
        modelDisplayName: lockedEntry.displayName,
        modelGroup: lockedEntry.visibility === 'hide' ? 'Hidden / Special' : 'Codex',
        reasoningEffort: concreteEffort,
        serviceTier: tier,
        shellModel: draft.shellModel ? String(draft.shellModel).trim() : '',
        shellEffort: draft.shellEffort
          ? normalizeShellEffort(draft.shellEffort, '')
          : '',
        workspace,
        sandbox,
        ownedPaths: Array.isArray(draft.ownedPaths) ? draft.ownedPaths : [],
        task: String(draft.task || draft.brief || '').trim(),
        rationale,
      },
    };
  }

  // agent_auto mode OR explicit manual override from user editing approval card
  const allowedPoolInfo = !respectManualOverride
    ? resolveAgentAllowedPool(catalog, mergedSettings)
    : null;
  const allowedSlugSet = allowedPoolInfo
    ? new Set(allowedPoolInfo.slugs)
    : null;

  if (draft.model) {
    const modelEntry = findCodexModel(catalog, draft.model);

    // Manual user edits from approval card validate strictly against full catalog (bypass whitelist)
    if (respectManualOverride) {
      if (!modelEntry) {
        const available = (catalog?.models || []).map((m) => m.slug).join(', ');
        return {
          ok: false,
          errors: [
            `Unknown Codex model "${draft.model}". Available local Codex models: ${available || '(none)'}`,
          ],
        };
      }

      const rawEff = String(
        draft.reasoningEffort || mergedSettings.defaultCodexEffort || '',
      )
        .trim()
        .toLowerCase();
      const concreteEffort =
        !rawEff || rawEff === AUTO_EFFORT
          ? pickEffortForRole(modelEntry, { role, complexity })
          : rawEff;

      const validated = validateCodexSelection(catalog, {
        model: modelEntry.slug,
        reasoningEffort: concreteEffort,
        serviceTier: draft.serviceTier || mergedSettings.defaultCodexServiceTier,
        allowAutoEffort: false,
      });
      if (!validated.ok) {
        return { ok: false, errors: validated.errors };
      }
      return {
        ok: true,
        worker: {
          name,
          role,
          complexity,
          provider: 'codex',
          ...validated.normalized,
          shellModel: draft.shellModel ? String(draft.shellModel).trim() : '',
          shellEffort: draft.shellEffort
            ? normalizeShellEffort(draft.shellEffort, '')
            : '',
          workspace,
          sandbox,
          ownedPaths: Array.isArray(draft.ownedPaths) ? draft.ownedPaths : [],
          task: String(draft.task || draft.brief || '').trim(),
          rationale:
            draft.rationale ||
            `User-selected Codex model (${validated.normalized.modelDisplayName})`,
        },
      };
    }

    // agent_auto mode: enforce allowedPool whitelist + per-model effort lock!
    if (modelEntry && (!allowedSlugSet?.size || allowedSlugSet.has(modelEntry.slug))) {
      const { effort: concreteEffort, locked: effortLocked } =
        resolveEffortForAgentModel(modelEntry, {
          role,
          complexity,
          requestedEffort: draft.reasoningEffort,
          settings: mergedSettings,
        });

      const validated = validateCodexSelection(catalog, {
        model: modelEntry.slug,
        reasoningEffort: concreteEffort,
        serviceTier: draft.serviceTier || mergedSettings.defaultCodexServiceTier,
        allowAutoEffort: false,
      });
      if (!validated.ok) {
        return { ok: false, errors: validated.errors };
      }
      return {
        ok: true,
        worker: {
          name,
          role,
          complexity,
          provider: 'codex',
          ...validated.normalized,
          shellModel: draft.shellModel ? String(draft.shellModel).trim() : '',
          shellEffort: draft.shellEffort
            ? normalizeShellEffort(draft.shellEffort, '')
            : '',
          workspace,
          sandbox,
          ownedPaths: Array.isArray(draft.ownedPaths) ? draft.ownedPaths : [],
          task: String(draft.task || draft.brief || '').trim(),
          rationale: effortLocked
            ? `Agent-selected Codex model (${validated.normalized.modelDisplayName}, fixed effort=${validated.normalized.reasoningEffort})`
            : draft.rationale ||
              `Agent-selected Codex model (${validated.normalized.modelDisplayName})`,
        },
      };
    }

    // Requested model is outside user's agentAllowedModels whitelist (or unknown):
    // constrain automatically to best allowed model in allowedPoolInfo.models!
    if (allowedPoolInfo && allowedPoolInfo.models.length > 0) {
      const constrained = pickAutoCodexModel(catalog, {
        role,
        complexity,
        settings: mergedSettings,
        allowedModels: allowedPoolInfo.models,
      });
      const pickedEntry = findCodexModel(catalog, constrained.model);
      const { effort: finalEffort, locked: effortLocked } =
        resolveEffortForAgentModel(pickedEntry, {
          role,
          complexity,
          requestedEffort: draft.reasoningEffort,
          settings: mergedSettings,
        });

      return {
        ok: true,
        worker: {
          name,
          role,
          complexity,
          provider: 'codex',
          model: constrained.model,
          modelDisplayName: constrained.modelDisplayName,
          modelGroup: constrained.modelGroup,
          reasoningEffort: finalEffort,
          serviceTier: resolveServiceTierSafe(
            pickedEntry,
            draft.serviceTier || constrained.serviceTier || 'default',
          ),
          shellModel: draft.shellModel ? String(draft.shellModel).trim() : '',
          shellEffort: draft.shellEffort
            ? normalizeShellEffort(draft.shellEffort, '')
            : '',
          workspace,
          sandbox,
          ownedPaths: Array.isArray(draft.ownedPaths) ? draft.ownedPaths : [],
          task: String(draft.task || draft.brief || '').trim(),
          rationale: `Constrained to user whitelist (requested "${draft.model}" outside allowed pool -> ${constrained.modelDisplayName}${effortLocked ? `, fixed effort=${finalEffort}` : ''})`,
        },
      };
    }

    const available = (catalog?.models || []).map((m) => m.slug).join(', ');
    return {
      ok: false,
      errors: [
        `Unknown Codex model "${draft.model}". Available local Codex models: ${available || '(none)'}`,
      ],
    };
  }

  const autoPicked = pickAutoCodexModel(catalog, {
    role,
    complexity,
    settings: mergedSettings,
    allowedModels: allowedPoolInfo?.models || null,
  });
  const pickedEntry = findCodexModel(catalog, autoPicked.model);
  const { effort: finalEffort, locked: effortLocked } =
    resolveEffortForAgentModel(pickedEntry, {
      role,
      complexity,
      requestedEffort: draft.reasoningEffort,
      settings: mergedSettings,
    });

  return {
    ok: true,
    worker: {
      name,
      role,
      complexity,
      provider: 'codex',
      model: autoPicked.model,
      modelDisplayName: autoPicked.modelDisplayName,
      modelGroup: autoPicked.modelGroup,
      reasoningEffort: finalEffort,
      serviceTier: resolveServiceTierSafe(
        pickedEntry,
        draft.serviceTier || autoPicked.serviceTier || 'default',
      ),
      shellModel: draft.shellModel ? String(draft.shellModel).trim() : '',
      shellEffort: draft.shellEffort
        ? normalizeShellEffort(draft.shellEffort, '')
        : '',
      workspace,
      sandbox,
      ownedPaths: Array.isArray(draft.ownedPaths) ? draft.ownedPaths : [],
      task: String(draft.task || draft.brief || '').trim(),
      rationale: effortLocked
        ? `${draft.rationale || autoPicked.rationale} (fixed effort=${finalEffort})`
        : draft.rationale || autoPicked.rationale,
    },
  };
}
