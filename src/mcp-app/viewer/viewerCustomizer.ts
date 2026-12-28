// Copyright (c) 2026 Hugo Drumond Jacob
// SPDX-License-Identifier: MIT
// Licensed under the MIT License. See LICENSE for details.

import {
  buildIterationParameterSnapshot,
  diffIterationParameters,
  formatParameterStateValue,
  normalizeIterationDescription,
} from '../../shared/iterationHistory.ts';
import { applyCustomizerValuesToSource } from '../../shared/openscadParser.ts';
import type {
  CustomizerParameter,
  IterationParameterEntry,
  ParameterDiffItem,
  ParameterValue,
} from '../../shared/protocol.ts';
import { vdom } from './viewerDom.ts';
import {
  getActiveIterationSummary,
  isViewingHistoricalIteration,
  renderConsoleLogs,
  rpcRequest,
  syncDrawerWorkspaceLayout,
  vhooks,
  vruntime,
  vstate,
} from './viewerState.ts';
import type { CustomizerRenderDiffContext, CustomizerRenderOptions } from './viewerTypes.ts';

export function setCustomizerDrawerOpen(open: boolean, source: 'user' | 'history_auto'): void {
  vdom.customizerDrawer.classList.toggle('hidden', !open);
  vdom.btnCustomizer.classList.toggle('active', open);
  if (source === 'user') {
    vstate.customizerOpenedByUser = open;
    vstate.customizerAutoOpenedForHistory = false;
    if (isViewingHistoricalIteration()) {
      vstate.customizerUserDismissedWhileHistorical = !open;
    }
  } else {
    vstate.customizerAutoOpenedForHistory = open;
  }
  syncDrawerWorkspaceLayout();
}

export function updateHistoricalCustomizerGuard(): void {
  const historical = isViewingHistoricalIteration();
  vdom.customizerDrawer.classList.toggle('customizer-readonly', historical);
  if (vdom.customizerReadonlyBadge) {
    vdom.customizerReadonlyBadge.classList.toggle('hidden', !historical);
  }
  if (vdom.customizerReadonlyBanner) {
    vdom.customizerReadonlyBanner.classList.toggle('hidden', !historical);
    if (historical) {
      const label = vstate.activeDiffRangeLabel
        ? `diff ${vstate.activeDiffRangeLabel}`
        : (getActiveIterationSummary()?.label ?? 'historical iteration');
      vdom.customizerReadonlyBanner.textContent =
        `Viewing ${label} — Params are read-only. Switch to latest iteration to edit parameters.`;
    }
  }
  const controls = vdom.customizerBody.querySelectorAll<HTMLInputElement | HTMLSelectElement | HTMLButtonElement>(
    'input, select, button'
  );
  controls.forEach((ctrl) => {
    ctrl.disabled = historical;
    if (historical) {
      ctrl.title = 'Params are read-only on historical iterations — switch to latest iteration to edit';
    }
  });
  vdom.btnCustomizerReset.disabled = historical;
  vdom.btnCustomizerReset.title = historical
    ? 'Switch to latest iteration to reset parameters'
    : 'Reset Customizer parameters';
  vdom.btnCustomizerSave.disabled = historical;
  vdom.btnCustomizerSave.title = historical
    ? 'Switch to latest iteration to save parameters to file'
    : 'Save Customizer parameters to .scad file';
  vdom.btnCustomizerSave.classList.toggle('hidden', !vstate.canWriteFile || !vstate.currentFileUri);

  // Automatically display read-only Params side-by-side next to History when navigating old versions
  if (historical) {
    if (
      vstate.historyDrawerOpen &&
      !vstate.customizerUserDismissedWhileHistorical &&
      vdom.customizerDrawer.classList.contains('hidden')
    ) {
      setCustomizerDrawerOpen(true, 'history_auto');
    }
  } else {
    vstate.customizerUserDismissedWhileHistorical = false;
    if (vstate.customizerAutoOpenedForHistory && !vstate.customizerOpenedByUser) {
      setCustomizerDrawerOpen(false, 'history_auto');
    }
  }
}

export function buildSyntheticParametersFromState(
  state: Record<string, ParameterValue> | undefined
): CustomizerParameter[] {
  if (!state) return [];
  return Object.keys(state).map((name) => {
    const val = state[name];
    const type: CustomizerParameter['type'] =
      typeof val === 'boolean'
        ? 'boolean'
        : typeof val === 'number'
          ? 'number'
          : Array.isArray(val)
            ? 'vector'
            : 'string';
    return { name, section: 'Parameters', description: '', type, value: val, line: 0 };
  });
}

export function buildBaselineParametersForDiff(
  diffCtx: CustomizerRenderDiffContext
): { params: CustomizerParameter[]; overrides: Record<string, ParameterValue> } {
  if (diffCtx.fromParameters && diffCtx.fromParameters.length > 0) {
    return {
      params: diffCtx.fromParameters,
      overrides: diffCtx.fromOverrides ?? {},
    };
  }
  const state = diffCtx.fromParameterState ?? diffCtx.fromOverrides ?? {};
  return { params: buildSyntheticParametersFromState(state), overrides: {} };
}

export function createMissingMetadataNote(titleText: string, bodyText: string): HTMLDivElement {
  const box = document.createElement('div');
  box.className = 'param-missing-metadata-note';
  box.dataset.missingMetadata = 'true';
  const titleEl = document.createElement('div');
  titleEl.className = 'param-missing-metadata-title';
  titleEl.textContent = titleText;
  box.appendChild(titleEl);
  const bodyEl = document.createElement('p');
  bodyEl.className = 'param-missing-metadata-body';
  bodyEl.textContent = bodyText;
  box.appendChild(bodyEl);
  return box;
}

export function renderCustomizerUI(
  parameters: CustomizerParameter[],
  activeOverrides: Record<string, ParameterValue> = vstate.customizerOverrides,
  diffCtx?: CustomizerRenderDiffContext,
  options?: CustomizerRenderOptions
): void {
  vstate.lastCustomizerRenderArgs = {
    parameters,
    activeOverrides: { ...activeOverrides },
    diffCtx,
    options,
  };
  vdom.customizerBody.innerHTML = '';
  vdom.btnCustomizerSave.classList.toggle('hidden', !vstate.canWriteFile || !vstate.currentFileUri);

  if (options?.missingMetadata) {
    const label = options.versionLabel || getActiveIterationSummary()?.label || 'this version';
    vdom.customizerBody.appendChild(
      createMissingMetadataNote(
        'No historical metadata',
        `No historical parameter metadata is stored for ${label}. Older versions without stored parameter metadata cannot display variable states or parameter diffs.`
      )
    );
    updateHistoricalCustomizerGuard();
    vhooks.updateExportStlButtonState();
    return;
  }

  if (options?.baselineMissingMetadata) {
    const fromLbl = options.baselineLabel || diffCtx?.fromLabel || 'the base version';
    const toLbl = options.versionLabel || diffCtx?.toLabel || 'the target version';
    vdom.customizerBody.appendChild(
      createMissingMetadataNote(
        'No historical metadata for base version',
        `No historical parameter metadata is stored for ${fromLbl}. Showing ${toLbl}'s parameters without a variable diff.`
      )
    );
  }

  const effectiveParameters =
    parameters.length > 0
      ? parameters
      : options?.parameterState && Object.keys(options.parameterState).length > 0
        ? buildSyntheticParametersFromState(options.parameterState)
        : parameters;
  const effectiveOverrides =
    parameters.length > 0 ? activeOverrides : {};

  const snapshot = buildIterationParameterSnapshot(effectiveParameters, effectiveOverrides);
  const diffItems: ParameterDiffItem[] | null =
    diffCtx && !options?.baselineMissingMetadata
      ? (() => {
          const baseline = buildBaselineParametersForDiff(diffCtx);
          return diffIterationParameters(
            baseline.params,
            baseline.overrides,
            effectiveParameters,
            effectiveOverrides
          );
        })()
      : null;
  const diffByName = new Map<string, ParameterDiffItem>();
  if (diffItems) {
    for (const item of diffItems) {
      diffByName.set(item.name, item);
    }
  }

  const removedItems = diffItems ? diffItems.filter((item) => item.status === 'removed') : [];

  if (snapshot.parameterEntries.length === 0 && removedItems.length === 0) {
    const p = document.createElement('p');
    p.className = 'muted';
    p.textContent = 'No top-level Customizer parameters found in this .scad file.';
    vdom.customizerBody.appendChild(p);
    updateHistoricalCustomizerGuard();
    vhooks.updateExportStlButtonState();
    return;
  }

  if (diffItems && diffCtx) {
    const addedCount = diffItems.filter((i) => i.status === 'added').length;
    const changedCount = diffItems.filter((i) => i.status === 'changed').length;
    const removedCount = removedItems.length;
    if (addedCount > 0 || changedCount > 0 || removedCount > 0) {
      const summaryEl = document.createElement('div');
      summaryEl.className = 'param-diff-summary';
      const lbl = document.createElement('span');
      lbl.className = 'param-diff-summary-label';
      lbl.textContent = `${diffCtx.fromLabel} → ${diffCtx.toLabel}:`;
      summaryEl.appendChild(lbl);
      if (addedCount > 0) {
        const b = document.createElement('span');
        b.className = 'param-diff-badge param-diff-badge-added';
        b.textContent = `+${addedCount} added`;
        summaryEl.appendChild(b);
      }
      if (changedCount > 0) {
        const b = document.createElement('span');
        b.className = 'param-diff-badge param-diff-badge-changed';
        b.textContent = `${changedCount} changed`;
        summaryEl.appendChild(b);
      }
      if (removedCount > 0) {
        const b = document.createElement('span');
        b.className = 'param-diff-badge param-diff-badge-removed';
        b.textContent = `-${removedCount} removed`;
        summaryEl.appendChild(b);
      }
      vdom.customizerBody.appendChild(summaryEl);
    }
  }

  type RenderRow =
    | { kind: 'active'; entry: IterationParameterEntry; diff?: ParameterDiffItem }
    | { kind: 'removed'; diff: ParameterDiffItem };

  const bySection = new Map<string, RenderRow[]>();
  for (const entry of snapshot.parameterEntries) {
    const arr = bySection.get(entry.section) ?? [];
    arr.push({ kind: 'active', entry, diff: diffByName.get(entry.name) });
    bySection.set(entry.section, arr);
  }
  for (const rem of removedItems) {
    const secName = rem.section || 'Parameters';
    const arr = bySection.get(secName) ?? [];
    arr.push({ kind: 'removed', diff: rem });
    bySection.set(secName, arr);
  }

  const scheduleRender = (): void => {
    if (isViewingHistoricalIteration()) {
      return;
    }
    vstate.renderGeneration++;
    vstate.liveCustomizerOverrides = { ...vstate.customizerOverrides };
    if (vstate.customizerDebounce) clearTimeout(vstate.customizerDebounce);
    vstate.customizerDebounce = setTimeout(() => {
      vstate.customizerDebounce = undefined;
      if (isViewingHistoricalIteration()) return;
      // Live Customizer slider drags intentionally omit recordTrigger so noisy drags are not recorded
      void vhooks.requestServerRender(true);
    }, 250);
  };

  const appendDiffBadge = (parent: HTMLElement, status: ParameterDiffItem['status']): void => {
    if (status === 'unchanged') return;
    const badge = document.createElement('span');
    badge.className = `param-diff-badge param-diff-badge-${status}`;
    badge.textContent =
      status === 'added' ? '+ Added' : status === 'removed' ? '− Removed' : 'Changed';
    parent.appendChild(badge);
  };

  for (const [section, list] of bySection.entries()) {
    const secEl = document.createElement('div');
    secEl.className = 'param-section';
    const title = document.createElement('div');
    title.className = 'param-section-title';
    title.textContent = section;
    secEl.appendChild(title);

    for (const row of list) {
      if (row.kind === 'removed') {
        const beforeEntry = row.diff.before;
        const field = document.createElement('div');
        field.className = 'param-field param-field-removed';
        field.dataset.paramName = row.diff.name;
        field.dataset.paramStatus = 'removed';
        const labelRow = document.createElement('div');
        labelRow.className = 'param-label-row';
        const labelLeft = document.createElement('span');
        labelLeft.className = 'param-label-left';
        const label = document.createElement('label');
        label.className = 'param-name';
        label.textContent = row.diff.name;
        labelLeft.appendChild(label);
        appendDiffBadge(labelLeft, 'removed');
        labelRow.appendChild(labelLeft);
        field.appendChild(labelRow);

        const prevBox = document.createElement('div');
        prevBox.className = 'param-removed-value';
        prevBox.textContent = `${diffCtx?.fromLabel ?? 'Before'}: ${
          beforeEntry ? formatParameterStateValue(beforeEntry.value) : '—'
        }`;
        field.appendChild(prevBox);
        secEl.appendChild(field);
        continue;
      }

      const param = row.entry;
      const val = param.value;
      const diffStatus = row.diff?.status ?? 'unchanged';

      const field = document.createElement('div');
      field.className = 'param-field';
      field.dataset.paramName = param.name;
      field.dataset.paramStatus = diffStatus;
      if (diffStatus === 'added') field.classList.add('param-field-added');
      else if (diffStatus === 'changed') field.classList.add('param-field-changed');

      const labelRow = document.createElement('div');
      labelRow.className = 'param-label-row';
      const labelLeft = document.createElement('span');
      labelLeft.className = 'param-label-left';
      const label = document.createElement('label');
      label.className = 'param-name';
      label.textContent = param.name;
      if (param.description) label.title = param.description;
      labelLeft.appendChild(label);
      appendDiffBadge(labelLeft, diffStatus);
      labelRow.appendChild(labelLeft);
      field.appendChild(labelRow);

      if (param.type === 'boolean') {
        const input = document.createElement('input');
        input.type = 'checkbox';
        input.checked = Boolean(val);
        input.addEventListener('change', () => {
          vstate.customizerOverrides[param.name] = input.checked;
          scheduleRender();
        });
        labelRow.appendChild(input);
      } else if (param.type === 'enum' && param.options) {
        const select = document.createElement('select');
        select.className = 'param-input';
        let matchedOption = false;
        for (const opt of param.options) {
          const optEl = document.createElement('option');
          optEl.value = String(opt.value);
          optEl.textContent = opt.label;
          if (String(val) === String(opt.value)) {
            optEl.selected = true;
            matchedOption = true;
          }
          select.appendChild(optEl);
        }
        if (!matchedOption) {
          const fallbackOpt = document.createElement('option');
          fallbackOpt.value = String(val);
          fallbackOpt.textContent = String(val);
          fallbackOpt.selected = true;
          select.appendChild(fallbackOpt);
        }
        select.addEventListener('change', () => {
          const matched = param.options?.find((o) => String(o.value) === select.value);
          vstate.customizerOverrides[param.name] = matched ? matched.value : select.value;
          vhooks.updateExportStlButtonState();
          scheduleRender();
        });
        field.appendChild(select);
      } else if (param.type === 'number') {
        const numVal = Number(val);
        const valDisplay = document.createElement('span');
        valDisplay.className = 'param-value';
        valDisplay.textContent = String(numVal);
        labelRow.appendChild(valDisplay);

        if (param.min !== undefined && param.max !== undefined && param.max > param.min) {
          const slider = document.createElement('input');
          slider.type = 'range';
          slider.className = 'param-slider';
          slider.min = String(param.min);
          slider.max = String(param.max);
          slider.step = String(
            param.step && param.step > 0 ? param.step : (param.max - param.min) / 100
          );
          slider.value = String(numVal);
          slider.addEventListener('input', () => {
            const v = Number(slider.value);
            valDisplay.textContent = String(v);
            vstate.customizerOverrides[param.name] = v;
            scheduleRender();
          });
          field.appendChild(slider);
        } else {
          const input = document.createElement('input');
          input.type = 'number';
          input.className = 'param-input';
          if (param.step !== undefined && param.step > 0) input.step = String(param.step);
          input.value = String(numVal);
          input.addEventListener('change', () => {
            const v = Number(input.value);
            if (!Number.isNaN(v)) {
              valDisplay.textContent = String(v);
              vstate.customizerOverrides[param.name] = v;
              scheduleRender();
            }
          });
          field.appendChild(input);
        }
      } else if (param.type === 'vector' && Array.isArray(val)) {
        const vecRow = document.createElement('div');
        vecRow.className = 'param-vector-row';
        const vec = [...val];
        vec.forEach((v, idx) => {
          const input = document.createElement('input');
          input.type = 'number';
          input.className = 'param-input';
          input.value = String(v);
          if (param.step !== undefined && param.step > 0) input.step = String(param.step);
          input.addEventListener('change', () => {
            const parsed = Number(input.value);
            if (!Number.isNaN(parsed)) {
              vec[idx] = parsed;
              vstate.customizerOverrides[param.name] = [...vec];
              scheduleRender();
            }
          });
          vecRow.appendChild(input);
        });
        field.appendChild(vecRow);
      } else {
        const input = document.createElement('input');
        input.type = 'text';
        input.className = 'param-input';
        input.value = String(val);
        input.addEventListener('change', () => {
          vstate.customizerOverrides[param.name] = input.value;
          vhooks.updateExportStlButtonState();
          scheduleRender();
        });
        field.appendChild(input);
      }

      if (diffStatus === 'changed' && row.diff?.before) {
        const prevLine = document.createElement('div');
        prevLine.className = 'param-diff-prev';
        prevLine.textContent = `${diffCtx?.fromLabel ?? 'Before'}: ${formatParameterStateValue(row.diff.before.value)} → ${formatParameterStateValue(val)}`;
        field.appendChild(prevLine);
      }

      secEl.appendChild(field);
    }

    vdom.customizerBody.appendChild(secEl);
  }

  updateHistoricalCustomizerGuard();
  vhooks.updateExportStlButtonState();
}

export function bindCustomizerEvents(): void {
  vdom.btnCustomizer.addEventListener('click', () => {
    setCustomizerDrawerOpen(vdom.customizerDrawer.classList.contains('hidden'), 'user');
  });
  vdom.btnCustomizerReset.addEventListener('click', () => {
    if (isViewingHistoricalIteration()) return;
    if (vstate.customizerDebounce) {
      clearTimeout(vstate.customizerDebounce);
      vstate.customizerDebounce = undefined;
    }
    vstate.customizerOverrides = {};
    vstate.liveCustomizerOverrides = {};
    vstate.customizerSchemaKey = '';
    void vhooks.requestServerRender(true);
  });
  vdom.btnCustomizerSave.addEventListener('click', async () => {
    if (isViewingHistoricalIteration()) return;
    if (vstate.customizerDebounce) {
      clearTimeout(vstate.customizerDebounce);
      vstate.customizerDebounce = undefined;
    }
    const overrideEntries = Object.entries(vstate.customizerOverrides);
    if (!vstate.canWriteFile || !vstate.currentFileUri || overrideEntries.length === 0) return;
    try {
      const updated = applyCustomizerValuesToSource(vstate.currentSourceCode, vstate.customizerOverrides);
      const customizerDesc = normalizeIterationDescription(
        `Customizer: ${overrideEntries
          .slice(0, 4)
          .map(([k, v]) => `${k}=${JSON.stringify(v)}`)
          .join(', ')}${overrideEntries.length > 4 ? ` +${overrideEntries.length - 4} more` : ''}`
      );
      await rpcRequest('com.google.antigravity/resources/write', {
        uri: vstate.currentFileUri,
        text: updated,
      });
      vstate.currentSourceCode = updated;
      vstate.customizerOverrides = {};
      vstate.liveCustomizerOverrides = {};
      vstate.customizerSchemaKey = '';
      await vhooks.requestServerRender(true, 'customizer_save', customizerDesc);
    } catch (err) {
      renderConsoleLogs([], `Save failed: ${err instanceof Error ? err.message : String(err)}`);
    }
  });
  vdom.btnConsole.addEventListener('click', () => {
    const hidden = vdom.consoleDrawer.classList.toggle('hidden');
    vdom.btnConsole.classList.toggle('active', !hidden);
    vruntime.renderer3d.resize();
  });
  vdom.btnConsoleClear.addEventListener('click', () => {
    vdom.consoleBody.innerHTML = '';
    vdom.consoleBadge.classList.add('hidden');
  });
  vdom.btnConsoleClose.addEventListener('click', () => {
    vdom.consoleDrawer.classList.add('hidden');
    vdom.btnConsole.classList.remove('active');
    vruntime.renderer3d.resize();
  });
}
