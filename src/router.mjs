import {
  AUTO_EFFORT,
  findCodexModel,
  pickNearestEffort,
  validateCodexSelection,
} from './models.mjs';

export const DEFAULT_SETTINGS = Object.freeze({
  defaultApprovalMode: 'confirm', // 'confirm' (wait for user) | 'auto'
  modelSelectionMode: 'global_fixed', // 'global_fixed' (lock to global default) | 'agent_auto'
  defaultCodexModel: 'gpt-6.2-sol',
  defaultCodexEffort: 'high', // concrete effort or 'auto' (Agent Auto effort)
  defaultCodexServiceTier: 'default',
  defaultShellModel: 'Gemini 4 Hydrogen',
  locale: 'zh-CN', // 'zh-CN' | 'en'
  permissionProfile: 'turbo',
  showHiddenModels: false,
  roleOverrides: {},
  nativeModelsSnapshot: [],
});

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
  { role = 'coder', complexity = 'medium', settings = DEFAULT_SETTINGS } = {},
) {
  const mergedSettings = { ...DEFAULT_SETTINGS, ...(settings || {}) };
  const roleKey = String(role || 'coder').trim().toLowerCase();
  const compKey = String(complexity || 'medium').trim().toLowerCase();

  // 1. Honor explicit user role override if configured and valid
  const override = mergedSettings.roleOverrides?.[roleKey];
  if (override && override.provider !== 'native' && override.model) {
    const ovEntry = findCodexModel(catalog, override.model);
    if (ovEntry) {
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

  const visible = (catalog?.models || []).filter((m) => m.visibility === 'list');
  const pool = visible.length ? visible : catalog?.allModels || [];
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

  const defaultEntry =
    findCodexModel(catalog, mergedSettings.defaultCodexModel) || pool[0];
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

  const resolvedEffort = pickEffortForRole(chosen, {
    role: roleKey,
    complexity: compKey,
    fallbackEffort: mergedSettings.defaultCodexEffort,
  });

  return {
    model: chosen.slug,
    modelDisplayName: chosen.displayName,
    modelGroup: chosen.visibility === 'hide' ? 'Hidden / Special' : 'Codex',
    reasoningEffort: resolvedEffort,
    serviceTier: mergedSettings.defaultCodexServiceTier || 'default',
    rationale,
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
        shellModel: draft.shellModel || mergedSettings.defaultShellModel,
        workspace,
        sandbox,
        ownedPaths: Array.isArray(draft.ownedPaths) ? draft.ownedPaths : [],
        task: String(draft.task || draft.brief || '').trim(),
        rationale,
      },
    };
  }

  // agent_auto mode OR explicit manual override from user editing approval card
  if (draft.model) {
    const modelEntry = findCodexModel(catalog, draft.model);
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

    let concreteEffort;
    if (!rawEff || rawEff === AUTO_EFFORT) {
      concreteEffort = pickEffortForRole(modelEntry, { role, complexity });
    } else if (respectManualOverride) {
      // Validate strict user selection when manually picking an effort
      concreteEffort = rawEff;
    } else {
      concreteEffort = pickNearestEffort(modelEntry, rawEff);
    }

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
        shellModel: draft.shellModel || mergedSettings.defaultShellModel,
        workspace,
        sandbox,
        ownedPaths: Array.isArray(draft.ownedPaths) ? draft.ownedPaths : [],
        task: String(draft.task || draft.brief || '').trim(),
        rationale:
          draft.rationale ||
          (respectManualOverride
            ? `User-selected Codex model (${validated.normalized.modelDisplayName})`
            : `Agent-selected Codex model (${validated.normalized.modelDisplayName})`),
      },
    };
  }

  const autoPicked = pickAutoCodexModel(catalog, {
    role,
    complexity,
    settings: mergedSettings,
  });
  const pickedEntry = findCodexModel(catalog, autoPicked.model);
  const requestedEffort = String(draft.reasoningEffort || '').trim().toLowerCase();
  const finalEffort =
    requestedEffort && requestedEffort !== AUTO_EFFORT
      ? pickNearestEffort(pickedEntry, requestedEffort)
      : autoPicked.reasoningEffort;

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
      shellModel: draft.shellModel || mergedSettings.defaultShellModel,
      workspace,
      sandbox,
      ownedPaths: Array.isArray(draft.ownedPaths) ? draft.ownedPaths : [],
      task: String(draft.task || draft.brief || '').trim(),
      rationale: draft.rationale || autoPicked.rationale,
    },
  };
}
