import {
  findCodexModel,
  pickNearestEffort,
  validateCodexSelection,
} from './models.mjs';

export const DEFAULT_SETTINGS = Object.freeze({
  defaultApprovalMode: 'confirm', // 'confirm' (wait for user) | 'auto'
  defaultCodexModel: 'gpt-6.2-sol',
  defaultCodexEffort: 'high',
  defaultCodexServiceTier: 'default',
  defaultShellModel: 'Gemini 4 Hydrogen',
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

export function pickAutoCodexModel(catalog, { role = 'coder', complexity = 'medium', settings = DEFAULT_SETTINGS } = {}) {
  const mergedSettings = { ...DEFAULT_SETTINGS, ...(settings || {}) };
  const roleKey = String(role || 'coder').trim().toLowerCase();
  const compKey = String(complexity || 'medium').trim().toLowerCase();

  // 1. Honor explicit user role override if configured and valid
  const override = mergedSettings.roleOverrides?.[roleKey];
  if (override && override.provider !== 'native' && override.model) {
    const check = validateCodexSelection(catalog, {
      model: override.model,
      reasoningEffort: override.reasoningEffort,
      serviceTier: override.serviceTier,
    });
    if (check.ok) {
      return {
        ...check.normalized,
        rationale: `Matched saved role override for "${roleKey}"`,
      };
    }
  }

  const visible = (catalog?.models || []).filter((m) => m.visibility === 'list');
  const pool = visible.length ? visible : catalog?.allModels || [];
  if (!pool.length) {
    return {
      model: mergedSettings.defaultCodexModel,
      modelDisplayName: mergedSettings.defaultCodexModel,
      modelGroup: 'Codex',
      reasoningEffort: mergedSettings.defaultCodexEffort,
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
  let desiredEffort = mergedSettings.defaultCodexEffort || 'high';
  let rationale = `Default Codex worker preset (${defaultEntry.displayName})`;

  if (
    roleKey === 'architect' ||
    roleKey === 'debugger' ||
    roleKey === 'planner' ||
    compKey === 'critical'
  ) {
    chosen = astraEntry || defaultEntry;
    desiredEffort = compKey === 'critical' ? 'xhigh' : 'high';
    rationale = `Deep reasoning role (${roleKey}/${compKey}) -> ${chosen.displayName}`;
  } else if (roleKey === 'verifier' || roleKey === 'reviewer' || roleKey === 'auditor') {
    chosen =
      (terraEntry && terraEntry.slug !== defaultEntry.slug ? terraEntry : null) ||
      (astraEntry && astraEntry.slug !== defaultEntry.slug ? astraEntry : null) ||
      defaultEntry;
    desiredEffort = compKey === 'low' ? 'medium' : 'high';
    rationale = `Cross-model verification (${roleKey}) -> ${chosen.displayName}`;
  } else if (roleKey === 'researcher' || roleKey === 'docs' || roleKey === 'explorer') {
    chosen = compKey === 'high' ? defaultEntry : lunaEntry || defaultEntry;
    desiredEffort = compKey === 'high' ? 'high' : compKey === 'low' ? 'low' : 'medium';
    rationale = `Fast exploration/docs role (${roleKey}) -> ${chosen.displayName}`;
  } else {
    // coder / tester / refactor / worker
    chosen = defaultEntry;
    if (compKey === 'low') {
      desiredEffort = 'medium';
    } else if (compKey === 'high') {
      desiredEffort = mergedSettings.defaultCodexEffort || 'high';
    } else {
      desiredEffort = mergedSettings.defaultCodexEffort || 'high';
    }
    rationale = `Primary coding role (${roleKey}/${compKey}) -> ${chosen.displayName}`;
  }

  const resolvedEffort = pickNearestEffort(chosen, desiredEffort);
  return {
    model: chosen.slug,
    modelDisplayName: chosen.displayName,
    modelGroup: chosen.visibility === 'hide' ? 'Hidden / Special' : chosen.group,
    reasoningEffort: resolvedEffort,
    serviceTier: mergedSettings.defaultCodexServiceTier || 'default',
    rationale,
  };
}

export function resolveWorkerDraft(catalog, draft, index, settings = DEFAULT_SETTINGS) {
  const mergedSettings = { ...DEFAULT_SETTINGS, ...(settings || {}) };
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

  // Codex worker
  if (draft.model) {
    const validated = validateCodexSelection(catalog, {
      model: draft.model,
      reasoningEffort: draft.reasoningEffort || mergedSettings.defaultCodexEffort,
      serviceTier: draft.serviceTier || mergedSettings.defaultCodexServiceTier,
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
        rationale: draft.rationale || `Explicitly selected Codex model (${validated.normalized.modelDisplayName})`,
      },
    };
  }

  const autoPicked = pickAutoCodexModel(catalog, {
    role,
    complexity,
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
      reasoningEffort: draft.reasoningEffort
        ? pickNearestEffort(
            findCodexModel(catalog, autoPicked.model),
            draft.reasoningEffort,
          )
        : autoPicked.reasoningEffort,
      serviceTier: draft.serviceTier || autoPicked.serviceTier || 'default',
      shellModel: draft.shellModel || mergedSettings.defaultShellModel,
      workspace,
      sandbox,
      ownedPaths: Array.isArray(draft.ownedPaths) ? draft.ownedPaths : [],
      task: String(draft.task || draft.brief || '').trim(),
      rationale: draft.rationale || autoPicked.rationale,
    },
  };
}
