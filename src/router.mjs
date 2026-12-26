import {
  AUTO_EFFORT,
  findCodexModel,
  pickNearestEffort,
  validateCodexSelection,
} from './models.mjs';

export const RECLAIM_TTL_OPTIONS = Object.freeze([1, 4, 24, 168]);
export const WORKER_API_IDLE_TIMEOUT_OPTIONS = Object.freeze([0, 5, 10, 15, 20, 30]);
export const WORKER_CMD_IDLE_WARN_OPTIONS = Object.freeze([0, 10, 15, 20, 30]);
export const WORKER_LONG_RUN_WARN_OPTIONS = Object.freeze([0, 15, 25, 45, 60]);

export function normalizeReclaimTtlHours(raw, fallback = 168) {
  const num = Number(raw);
  if (RECLAIM_TTL_OPTIONS.includes(num)) return num;
  return RECLAIM_TTL_OPTIONS.includes(fallback) ? fallback : 168;
}

// Only an explicit zero disables a safeguard. Empty strings and null are not zero.
function workerSettingNumber(raw) {
  return typeof raw === 'string' && raw.trim() ? Number(raw) : raw;
}

function normalizeWorkerMinutes(raw, fallback, options, defaultValue) {
  const value = workerSettingNumber(raw);
  if (options.includes(value)) return value;
  return options.includes(fallback) ? fallback : defaultValue;
}

export function normalizeWorkerApiIdleTimeoutMin(raw, fallback = 10) {
  return normalizeWorkerMinutes(raw, fallback, WORKER_API_IDLE_TIMEOUT_OPTIONS, 10);
}

export function normalizeWorkerCmdIdleWarnMin(raw, fallback = 15) {
  return normalizeWorkerMinutes(raw, fallback, WORKER_CMD_IDLE_WARN_OPTIONS, 15);
}

export function normalizeWorkerLongRunWarnMin(raw, fallback = 25) {
  return normalizeWorkerMinutes(raw, fallback, WORKER_LONG_RUN_WARN_OPTIONS, 25);
}

export function normalizeContextThresholdPct(raw, fallback = 60) {
  const value = workerSettingNumber(raw);
  const block = fallback === DEFAULT_SETTINGS.workerContextBlockPct;
  return value === 0 || (Number.isInteger(value) &&
    value >= (block ? 40 : 30) && value <= (block ? 95 : 90))
    ? value
    : fallback;
}

export const DEFAULT_SETTINGS = Object.freeze({
  defaultApprovalMode: 'confirm', // 'confirm' (wait for user) | 'auto'
  modelSelectionMode: 'global_fixed', // 'global_fixed' (lock to global default) | 'agent_auto'
  defaultCodexModel: 'gpt-6.2-sol',
  defaultCodexEffort: 'high', // concrete effort or 'auto' (Auto Effort by task difficulty)
  defaultCodexServiceTier: 'default',
  agentAllowedModels: [], // empty = all visible models; non-empty = explicit slug[] whitelist for agent_auto
  agentModelEfforts: {}, // slug -> 'auto' (by task difficulty) | concrete effort (hard-locked for that model in agent_auto)
  workerApiIdleTimeoutMin: 10,
  workerCmdIdleWarnMin: 15,
  workerLongRunWarnMin: 25,
  workerContextAutoCompactPct: 60,
  workerContextBlockPct: 80,
  autoReclaimEnabled: true, // periodic & cold-start cleanup of finished Codex sessions & clean worktrees
  reclaimTtlHours: 168, // 1 | 4 | 24 | 168 (7d archive-first default)
  reclaimSkipDirtyWorktrees: true, // protect worktrees with uncommitted changes or unmerged commits during auto-reclaim
  locale: 'zh-CN', // 'zh-CN' | 'en'
  permissionProfile: 'turbo',
  showHiddenModels: false,
  roleOverrides: {},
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

function getRoleOverride(settings, role) {
  const roleKey = String(role || 'coder').trim().toLowerCase();
  const raw = settings?.roleOverrides?.[roleKey];
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  return raw;
}

function roleOverrideMatchesModel(override, modelEntry, catalog = null) {
  if (!override) return false;
  if (!override.model) return true;
  if (!modelEntry) return false;
  const ovSlug = String(override.model).trim().toLowerCase();
  if (
    modelEntry.slug?.toLowerCase() === ovSlug ||
    modelEntry.displayName?.toLowerCase() === ovSlug
  ) {
    return true;
  }
  if (catalog) {
    const ovEntry = findCodexModel(catalog, override.model);
    if (ovEntry && ovEntry.slug === modelEntry.slug) return true;
  }
  return false;
}

function getRoleOverrideEffort(override, modelEntry, catalog = null) {
  if (!roleOverrideMatchesModel(override, modelEntry, catalog)) return null;
  const rawEff = String(override?.reasoningEffort || '').trim().toLowerCase();
  if (!rawEff || rawEff === AUTO_EFFORT) return null;
  return pickNearestEffort(modelEntry, rawEff);
}

/**
 * Summarize configured roleOverrides normalized against the active catalog so
 * codex_list_models displays the exact same effort-lock precedence as router.mjs
 * (roleOverrides > agentModelEfforts > requested/role default when role/model matches).
 */
export function summarizeRoleOverrides(settings = DEFAULT_SETTINGS, catalog = null) {
  const raw = settings?.roleOverrides;
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return [];
  const entries = [];
  for (const [rawRole, ov] of Object.entries(raw)) {
    if (!ov || typeof ov !== 'object' || Array.isArray(ov)) continue;
    const role = String(rawRole || '').trim().toLowerCase();
    if (!role) continue;
    const modelEntry = ov.model && catalog ? findCodexModel(catalog, ov.model) : null;
    const model = modelEntry ? modelEntry.slug : ov.model ? String(ov.model).trim() : null;
    const rawEff = String(ov.reasoningEffort || '').trim().toLowerCase();
    const reasoningEffort =
      rawEff && rawEff !== AUTO_EFFORT
        ? modelEntry
          ? pickNearestEffort(modelEntry, rawEff)
          : rawEff
        : null;
    const serviceTier = ov.serviceTier
      ? String(ov.serviceTier).trim().toLowerCase()
      : null;
    if (!model && !reasoningEffort && !serviceTier) continue;
    entries.push({
      role,
      model,
      reasoningEffort,
      serviceTier,
      matchesModel(targetModelEntry) {
        return roleOverrideMatchesModel(ov, targetModelEntry, catalog);
      },
      resolveEffortForModel(targetModelEntry) {
        return getRoleOverrideEffort(ov, targetModelEntry, catalog);
      },
    });
  }
  return entries;
}

export function resolveEffortForAgentModel(
  modelEntry,
  {
    role = 'coder',
    complexity = 'medium',
    requestedEffort = '',
    settings = DEFAULT_SETTINGS,
    catalog = null,
    workerCount = null,
  } = {},
) {
  const override = getRoleOverride(settings, role);
  const roleOverrideEffort = getRoleOverrideEffort(override, modelEntry, catalog);
  if (roleOverrideEffort) {
    return { effort: roleOverrideEffort, locked: true, source: 'role_override' };
  }

  const configured = String(
    settings?.agentModelEfforts?.[modelEntry?.slug] || AUTO_EFFORT,
  )
    .trim()
    .toLowerCase();

  if (configured && configured !== AUTO_EFFORT) {
    const locked = pickNearestEffort(modelEntry, configured);
    return { effort: locked, locked: true, source: 'agent_model_effort' };
  }

  const req = String(requestedEffort || '').trim().toLowerCase();
  const dynamic =
    req && req !== AUTO_EFFORT
      ? pickNearestEffort(modelEntry, req)
      : pickEffortForRole(modelEntry, { role, complexity, workerCount });
  return {
    effort: dynamic,
    locked: false,
    source: req && req !== AUTO_EFFORT ? 'requested' : 'role_default',
  };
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
    const staleSlugs = [];
    for (const raw of configured) {
      const entry = findCodexModel(catalog, raw);
      if (entry) {
        matchedSlugs.add(entry.slug);
      } else {
        staleSlugs.push(raw);
      }
    }
    const orderedAllowed = allModels.filter((m) => matchedSlugs.has(m.slug));
    if (orderedAllowed.length > 0) {
      return {
        isCustom: true,
        models: orderedAllowed,
        slugs: orderedAllowed.map((m) => m.slug),
        whitelistFallback: false,
        staleSlugs,
      };
    }
    return {
      isCustom: false,
      models: defaultPool,
      slugs: defaultPool.map((m) => m.slug),
      whitelistFallback: true,
      staleSlugs: configured,
    };
  }

  return {
    isCustom: false,
    models: defaultPool,
    slugs: defaultPool.map((m) => m.slug),
    whitelistFallback: false,
    staleSlugs: [],
  };
}

export const READ_ONLY_ROLES = Object.freeze(
  new Set(['reviewer', 'verifier', 'auditor', 'researcher', 'explorer', 'docs']),
);

const RESERVED_WORKER_NAMES = new Set(['all', 'coordinator']);
const WINDOWS_RESERVED_NAME_RE = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])$/i;

export function isWindowsReservedName(name) {
  return WINDOWS_RESERVED_NAME_RE.test(String(name || '').trim());
}

export function sanitizeWorkerName(rawName, fallbackIndex = 1) {
  let clean = String(rawName || '')
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, '-')
    .replace(/-+/g, '-')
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
  if (isWindowsReservedName(clean)) {
    clean = `${clean}-worker`;
  }
  if (clean.length > 24) {
    clean = clean.slice(0, 24).replace(/[-_]+$/, '') || `worker-${fallbackIndex}`;
    if (
      RESERVED_WORKER_NAMES.has(clean) ||
      clean.startsWith('coordinator-')
    ) {
      clean = `w-${clean}`.slice(0, 24).replace(/[-_]+$/, '');
    }
    if (isWindowsReservedName(clean)) {
      clean = `${clean}-w`;
    }
  }
  return clean;
}

export function makeDedupedWorkerName(baseName, seen) {
  if (!seen.has(baseName)) return baseName;
  let suffix = 2;
  while (true) {
    const suffixStr = `-${suffix}`;
    const maxPrefixLen = Math.max(1, 24 - suffixStr.length);
    const prefix = baseName.slice(0, maxPrefixLen).replace(/[-_]+$/, '') || 'w';
    const candidate = `${prefix}${suffixStr}`;
    if (!seen.has(candidate)) return candidate;
    suffix++;
  }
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
      error: `Worker name "${s}" is reserved.`,
    };
  }
  if (isWindowsReservedName(s)) {
    return {
      ok: false,
      error: `Worker name "${s}" is a reserved Windows device name.`,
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
  {
    role = 'coder',
    complexity = 'medium',
    fallbackEffort = 'high',
    workerCount = null,
  } = {},
) {
  const roleKey = String(role || 'coder').trim().toLowerCase();
  const compKey = String(complexity || 'medium').trim().toLowerCase();
  const safeFallback =
    fallbackEffort && fallbackEffort !== AUTO_EFFORT ? fallbackEffort : 'high';
  const isSingleWorker = Number(workerCount) === 1;

  let desired = safeFallback;
  if (
    roleKey === 'architect' ||
    roleKey === 'debugger' ||
    roleKey === 'planner'
  ) {
    if (compKey === 'critical') desired = isSingleWorker ? 'ultra' : 'max';
    else if (compKey === 'high') desired = 'xhigh';
    else if (compKey === 'low') desired = 'medium';
    else desired = 'high';
  } else if (roleKey === 'verifier' || roleKey === 'reviewer' || roleKey === 'auditor') {
    if (compKey === 'critical') desired = 'max';
    else if (compKey === 'high') desired = 'xhigh';
    else if (compKey === 'low') desired = 'medium';
    else desired = 'high';
  } else if (roleKey === 'researcher' || roleKey === 'docs' || roleKey === 'explorer') {
    if (compKey === 'critical') desired = 'xhigh';
    else if (compKey === 'high') desired = 'high';
    else if (compKey === 'low') desired = 'low';
    else desired = 'medium';
  } else {
    if (compKey === 'critical') desired = isSingleWorker ? 'ultra' : 'max';
    else if (compKey === 'high') desired = 'xhigh';
    else if (compKey === 'low') desired = 'medium';
    else desired = safeFallback;
  }

  return pickNearestEffort(modelEntry, desired);
}

export function pickAutoCodexModel(
  catalog,
  {
    role = 'coder',
    complexity = 'medium',
    settings = DEFAULT_SETTINGS,
    allowedModels = null,
    workerCount = null,
  } = {},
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
  const override = getRoleOverride(mergedSettings, roleKey);
  if (override && override.model) {
    const ovEntry = findCodexModel(catalog, override.model);
    if (ovEntry && (!allowedSlugSet.size || allowedSlugSet.has(ovEntry.slug))) {
      const {
        effort: ovEffort,
        locked: effortLocked,
        source: effortSource,
      } = resolveEffortForAgentModel(ovEntry, {
        role: roleKey,
        complexity: compKey,
        settings: mergedSettings,
        catalog,
        workerCount,
      });
      const check = validateCodexSelection(catalog, {
        model: ovEntry.slug,
        reasoningEffort: ovEffort,
        serviceTier: override.serviceTier
          ? override.serviceTier
          : resolveServiceTierSafe(ovEntry, mergedSettings.defaultCodexServiceTier),
      });
      if (check.ok) {
        return {
          ...check.normalized,
          effortLocked,
          effortSource,
          fromRoleOverride: true,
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

  const {
    effort: resolvedEffort,
    locked: effortLocked,
    source: effortSource,
  } = resolveEffortForAgentModel(chosen, {
    role: roleKey,
    complexity: compKey,
    settings: mergedSettings,
    catalog,
    workerCount,
  });

  return {
    model: chosen.slug,
    modelDisplayName: chosen.displayName,
    modelGroup: chosen.visibility === 'hide' ? 'Hidden / Special' : 'Codex',
    reasoningEffort: resolvedEffort,
    effortLocked,
    effortSource,
    serviceTier: override?.serviceTier || mergedSettings.defaultCodexServiceTier || 'default',
    rationale:
      effortSource === 'role_override'
        ? `${rationale} (role override effort=${resolvedEffort})`
        : effortLocked
          ? `${rationale} (fixed effort=${resolvedEffort})`
          : rationale,
  };
}

function resolveServiceTierSafe(modelEntry, desiredTier) {
  const t = String(desiredTier || 'default').trim().toLowerCase();
  if (t === 'off') return 'off';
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
  const rawWorkerCount = options.workerCount;
  const workerCount =
    rawWorkerCount !== null &&
    rawWorkerCount !== undefined &&
    Number.isFinite(Number(rawWorkerCount))
      ? Number(rawWorkerCount)
      : null;
  const name = sanitizeWorkerName(draft.name, index + 1);
  const role = String(draft.role || 'coder').trim().toLowerCase();
  const complexity = String(draft.complexity || 'medium').trim().toLowerCase();
  const isReadOnlyRole = READ_ONLY_ROLES.has(role);
  const workspace = ['inherit', 'share', 'branch'].includes(draft.workspace)
    ? draft.workspace
    : isReadOnlyRole || options.defaultWriteWorkspace === 'inherit'
      ? 'inherit'
      : 'share';

  const sandbox =
    draft.sandbox === 'read-only' || draft.sandbox === 'workspace-write'
      ? draft.sandbox
      : workspace === 'inherit' && isReadOnlyRole
        ? 'read-only'
        : 'workspace-write';

  // HARD SERVER-SIDE LOCK when modelSelectionMode === 'global_fixed' (unless user manually edited in card)
  const selectionMode =
    mergedSettings.modelSelectionMode === 'agent_auto'
      ? 'agent_auto'
      : 'global_fixed';

  if (!respectManualOverride && selectionMode === 'global_fixed') {
    const visible = (catalog?.models || []).filter((m) => m.visibility === 'list');
    const pool = visible.length ? visible : catalog?.allModels || [];
    const exactLocked = findCodexModel(catalog, mergedSettings.defaultCodexModel);
    const lockedEntry = exactLocked || pool[0];
    const fellBack = !exactLocked && Boolean(lockedEntry);

    if (!lockedEntry) {
      return {
        ok: false,
        errors: [
          `Configured global Codex model "${mergedSettings.defaultCodexModel}" not found in local Codex cache.`,
        ],
      };
    }

    const fallbackNotice = fellBack
      ? `Configured global_fixed model "${mergedSettings.defaultCodexModel}" is missing from local Codex cache; fell back to "${lockedEntry.slug}" (${lockedEntry.displayName}).`
      : null;
    const warnings = fallbackNotice ? [fallbackNotice] : [];

    const globalEffort = String(mergedSettings.defaultCodexEffort || 'high')
      .trim()
      .toLowerCase();

    let concreteEffort;
    let rationale;
    if (globalEffort === AUTO_EFFORT) {
      const requestedEffort = String(draft.reasoningEffort || '').trim().toLowerCase();
      const roleOvEffort = getRoleOverrideEffort(
        getRoleOverride(mergedSettings, role),
        lockedEntry,
        catalog,
      );
      concreteEffort =
        roleOvEffort ||
        (requestedEffort && requestedEffort !== AUTO_EFFORT
          ? pickNearestEffort(lockedEntry, requestedEffort)
          : pickEffortForRole(lockedEntry, { role, complexity, workerCount }));
      rationale =
        draft.rationale ||
        (fellBack
          ? `Fallback from missing global model "${mergedSettings.defaultCodexModel}" -> ${lockedEntry.displayName}, effort=${concreteEffort}`
          : roleOvEffort
            ? `Global locked model (${lockedEntry.displayName}), role override effort (${concreteEffort})`
            : `Global locked model (${lockedEntry.displayName}), agent-selected effort (${concreteEffort})`);
    } else {
      concreteEffort = pickNearestEffort(lockedEntry, globalEffort);
      rationale =
        draft.rationale ||
        (fellBack
          ? `Fallback from missing global model "${mergedSettings.defaultCodexModel}" -> ${lockedEntry.displayName} / ${concreteEffort}`
          : `Global locked (${lockedEntry.displayName} / ${concreteEffort})`);
    }

    const tier = resolveServiceTierSafe(
      lockedEntry,
      draft.serviceTier || mergedSettings.defaultCodexServiceTier,
    );

    const worker = {
      name,
      role,
      complexity,
      model: lockedEntry.slug,
      modelDisplayName: lockedEntry.displayName,
      modelGroup: lockedEntry.visibility === 'hide' ? 'Hidden / Special' : 'Codex',
      reasoningEffort: concreteEffort,
      serviceTier: tier,
      workspace,
      sandbox,
      ownedPaths: Array.isArray(draft.ownedPaths) ? draft.ownedPaths : [],
      task: String(draft.task || draft.brief || '').trim(),
      rationale,
    };
    if (fallbackNotice) {
      worker.fallbackNotice = fallbackNotice;
      worker.warnings = [...warnings];
    }

    return {
      ok: true,
      worker,
      warnings,
      fallbackNotice,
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
          ? pickEffortForRole(modelEntry, { role, complexity, workerCount })
          : rawEff;

      const hasExplicitServiceTier = Boolean(
        draft.serviceTier !== undefined &&
          draft.serviceTier !== null &&
          String(draft.serviceTier).trim() !== '',
      );
      const validated = validateCodexSelection(catalog, {
        model: modelEntry.slug,
        reasoningEffort: concreteEffort,
        serviceTier: hasExplicitServiceTier
          ? draft.serviceTier
          : resolveServiceTierSafe(
              modelEntry,
              mergedSettings.defaultCodexServiceTier || 'default',
            ),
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
          ...validated.normalized,
          workspace,
          sandbox,
          ownedPaths: Array.isArray(draft.ownedPaths) ? draft.ownedPaths : [],
          task: String(draft.task || draft.brief || '').trim(),
          rationale:
            draft.rationale ||
            `User-selected Codex model (${validated.normalized.modelDisplayName})`,
        },
        warnings: [],
        fallbackNotice: null,
      };
    }

    // agent_auto mode: enforce allowedPool whitelist + per-model / roleOverride effort precedence
    if (modelEntry && (!allowedSlugSet?.size || allowedSlugSet.has(modelEntry.slug))) {
      const {
        effort: concreteEffort,
        locked: effortLocked,
        source: effortSource,
      } = resolveEffortForAgentModel(modelEntry, {
        role,
        complexity,
        requestedEffort: draft.reasoningEffort,
        settings: mergedSettings,
        catalog,
        workerCount,
      });

      const roleOv = getRoleOverride(mergedSettings, role);
      const roleOvModelEntry = roleOv?.model
        ? findCodexModel(catalog, roleOv.model)
        : null;
      const matchedRoleServiceTier =
        roleOv?.serviceTier &&
        (!roleOv.model || roleOvModelEntry?.slug === modelEntry.slug)
          ? roleOv.serviceTier
          : null;
      const hasExplicitServiceTier = Boolean(
        draft.serviceTier !== undefined &&
          draft.serviceTier !== null &&
          String(draft.serviceTier).trim() !== '',
      );

      const validated = validateCodexSelection(catalog, {
        model: modelEntry.slug,
        reasoningEffort: concreteEffort,
        serviceTier: hasExplicitServiceTier
          ? draft.serviceTier
          : resolveServiceTierSafe(
              modelEntry,
              matchedRoleServiceTier ||
                mergedSettings.defaultCodexServiceTier ||
                'default',
            ),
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
          ...validated.normalized,
          workspace,
          sandbox,
          ownedPaths: Array.isArray(draft.ownedPaths) ? draft.ownedPaths : [],
          task: String(draft.task || draft.brief || '').trim(),
          rationale:
            effortSource === 'role_override'
              ? `Agent-selected Codex model (${validated.normalized.modelDisplayName}, role override effort=${validated.normalized.reasoningEffort})`
              : effortLocked
                ? `Agent-selected Codex model (${validated.normalized.modelDisplayName}, fixed effort=${validated.normalized.reasoningEffort})`
                : draft.rationale ||
                  `Agent-selected Codex model (${validated.normalized.modelDisplayName})`,
        },
        warnings: [],
        fallbackNotice: null,
      };
    }

    // Requested model is outside user's agentAllowedModels whitelist (or unknown):
    // constrain automatically to best allowed model in allowedPoolInfo.models
    if (allowedPoolInfo && allowedPoolInfo.models.length > 0) {
      const constrained = pickAutoCodexModel(catalog, {
        role,
        complexity,
        settings: mergedSettings,
        allowedModels: allowedPoolInfo.models,
        workerCount,
      });
      const pickedEntry = findCodexModel(catalog, constrained.model);
      const {
        effort: finalEffort,
        locked: effortLocked,
        source: effortSource,
      } = resolveEffortForAgentModel(pickedEntry, {
        role,
        complexity,
        requestedEffort: draft.reasoningEffort,
        settings: mergedSettings,
        catalog,
        workerCount,
      });

      return {
        ok: true,
        worker: {
          name,
          role,
          complexity,
          model: constrained.model,
          modelDisplayName: constrained.modelDisplayName,
          modelGroup: constrained.modelGroup,
          reasoningEffort: finalEffort,
          serviceTier: resolveServiceTierSafe(
            pickedEntry,
            draft.serviceTier || constrained.serviceTier || 'default',
          ),
          workspace,
          sandbox,
          ownedPaths: Array.isArray(draft.ownedPaths) ? draft.ownedPaths : [],
          task: String(draft.task || draft.brief || '').trim(),
          rationale: `Constrained to user whitelist (requested "${draft.model}" outside allowed pool -> ${constrained.modelDisplayName}${
            effortSource === 'role_override'
              ? `, role override effort=${finalEffort}`
              : effortLocked
                ? `, fixed effort=${finalEffort}`
                : ''
          })`,
        },
        warnings: [],
        fallbackNotice: null,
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
    workerCount,
  });
  const pickedEntry = findCodexModel(catalog, autoPicked.model);
  const {
    effort: finalEffort,
    locked: effortLocked,
    source: effortSource,
  } = resolveEffortForAgentModel(pickedEntry, {
    role,
    complexity,
    requestedEffort: draft.reasoningEffort,
    settings: mergedSettings,
    catalog,
    workerCount,
  });

  return {
    ok: true,
    worker: {
      name,
      role,
      complexity,
      model: autoPicked.model,
      modelDisplayName: autoPicked.modelDisplayName,
      modelGroup: autoPicked.modelGroup,
      reasoningEffort: finalEffort,
      serviceTier: resolveServiceTierSafe(
        pickedEntry,
        draft.serviceTier || autoPicked.serviceTier || 'default',
      ),
      workspace,
      sandbox,
      ownedPaths: Array.isArray(draft.ownedPaths) ? draft.ownedPaths : [],
      task: String(draft.task || draft.brief || '').trim(),
      rationale:
        effortSource === 'role_override'
          ? draft.rationale || autoPicked.rationale
          : effortLocked && draft.rationale
            ? `${draft.rationale} (fixed effort=${finalEffort})`
            : draft.rationale || autoPicked.rationale,
    },
    warnings: [],
    fallbackNotice: null,
  };
}
