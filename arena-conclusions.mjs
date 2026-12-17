/**
 * Сессия выводов арены: по итогам прогона арены (#688) формулируются предложения
 * по правке скилов и инструкций агентов.
 *
 * Несколько инстансов предлагают правки независимо, затем получают чужие
 * предложения и критикуют их; выживает то, что не опровергнуто. Повторяющиеся
 * по одной теме выводы склеиваются со счётчиком повторов. Выжившие оформляются
 * как dev-задачи с diff и ссылкой на прогон арены.
 *
 * Формат одного вывода (план #689, пункт 1):
 *  - observation — наблюдение, одно предложение.
 *  - evidence — доказательства: разбор раунда из арены (файл, строка, команда,
 *    вывод, цитата из сессии).
 *  - proposedFix — предлагаемая правка: { file, oldText, newText } и diff.
 *  - expectedEffect — ожидаемый эффект правки.
 *  - arenaRunId — ссылка на прогон арены (разборы раундов, вердикты, победитель).
 *
 * Нет внешних зависимостей — только встроенные модули Node.
 */

let nextId = 1;

/** Один разбор с доказательствами (файл, строка, команда, вывод). */
export class ReviewEvidence {
  constructor({ file, line, command, output, quote } = {}) {
    this.file = String(file ?? '');
    this.line = line !== undefined ? Number(line) : null;
    this.command = String(command ?? '');
    this.output = String(output ?? '');
    this.quote = String(quote ?? '');
  }
  toJSON() {
    return { file: this.file, line: this.line, command: this.command, output: this.output, quote: this.quote };
  }
}

/** Один вывод арены: наблюдение, доказательства, предлагаемая правка, эффект. */
export class ArenaConclusion {
  constructor({
    id,
    theme,
    observation,
    evidence = [],
    proposedFix = null,
    expectedEffect = '',
    arenaRunId = '',
  } = {}) {
    this.id = id != null ? String(id) : String(nextId++);
    this.theme = String(theme ?? '');
    this.observation = String(observation ?? '');
    this.evidence = Array.isArray(evidence)
      ? evidence.map((e) => (e instanceof ReviewEvidence ? e : new ReviewEvidence(e)))
      : [];
    this.proposedFix = proposedFix ? { ...proposedFix } : null;
    this.expectedEffect = String(expectedEffect ?? '');
    this.arenaRunId = String(arenaRunId ?? '');
    /** Критики чужих инстансов на это предложение. */
    this.critiques = [];
    /** Предложение опровергнуто хотя бы одной kritikой. */
    this.refuted = false;
    /** Сколько раз эта тема встречалась (включая это предложение после слияния). */
    this.repeatCount = 1;
  }

  /** Добавить критику инстанса. refuted — опровергает ли crítica предложение. */
  addCritique({ instanceId, reason, refuted } = {}) {
    this.critiques.push({
      instance: String(instanceId ?? ''),
      reason: String(reason ?? ''),
      refuted: Boolean(refuted),
      at: Date.now(),
    });
    if (refuted) this.refuted = true;
  }

  /** Жив ли вывод: не опровергнут críticas. */
  isSurviving() {
    return !this.refuted;
  }

  toJSON() {
    return {
      id: this.id,
      theme: this.theme,
      observation: this.observation,
      evidence: this.evidence.map((e) => e.toJSON()),
      proposedFix: this.proposedFix,
      expectedEffect: this.expectedEffect,
      arenaRunId: this.arenaRunId,
      critiques: this.critiques,
      refuted: this.refuted,
      repeatCount: this.repeatCount,
      surviving: this.isSurviving(),
    };
  }
}

/** Единый diff между двумя текстами файла (упрощённый unified diff). */
function unifiedDiff(oldText, newText, file) {
  const oldLines = String(oldText ?? '').split('\n');
  const newLines = String(newText ?? '').split('\n');
  const hunks = [];
  let oi = 0;
  let ni = 0;
  while (oi < oldLines.length || ni < newLines.length) {
    if (oldLines[oi] === newLines[ni]) {
      oi++;
      ni++;
      continue;
    }
    const start = { oi, ni };
    const removed = [];
    const added = [];
    while (oi < oldLines.length && ni < newLines.length && oldLines[oi] !== newLines[ni]) {
      removed.push(oldLines[oi]);
      added.push(newLines[ni]);
      oi++;
      ni++;
    }
    // Дописываем общий хвост, пока строки совпадают, ограничивая контекст.
    const context = [];
    let ci = 0;
    while (
      oi + ci < oldLines.length &&
      ni + ci < newLines.length &&
      oldLines[oi + ci] === newLines[ni + ci] &&
      ci < 3
    ) {
      context.push(oldLines[oi + ci]);
      ci++;
    }
    if (removed.length || added.length) {
      hunks.push({ start: { old: start.oi + 1, new: start.ni + 1 }, removed, added, context });
    }
    oi += ci;
    ni += ci;
  }
  if (hunks.length === 0 && oldLines.join('\n') !== newLines.join('\n')) {
    // Полная замена.
    hunks.push({ start: { old: 1, new: 1 }, removed: [...oldLines], added: [...newLines], context: [] });
  }
  const lines = [`--- a/${file}`, `+++ b/${file}`];
  for (const h of hunks) {
    lines.push(`@@ -${h.start.old},${h.removed.length} +${h.start.new},${h.added.length} @@`);
    for (const r of h.removed) lines.push(`-${r}`);
    for (const a of h.added) lines.push(`+${a}`);
    for (const c of h.context) lines.push(` ${c}`);
  }
  return lines.join('\n') + (lines.length ? '\n' : '');
}

/** Сессия выводов арены. */
export class ArenaConclusionsSession {
  constructor({ arenaRunId = '' } = {}) {
    this.arenaRunId = String(arenaRunId ?? '');
    this.proposals = new Map();
    this.order = [];
  }

  /** Инстанс предлагает правку независимо. Возвращает id предложения. */
  addProposal({ instanceId, theme, observation, evidence, proposedFix, expectedEffect } = {}) {
    if (!instanceId) throw new Error('arena-conclusions addProposal: instanceId обязателен');
    if (!theme) throw new Error('arena-conclusions addProposal: theme обязателен');
    if (!observation) throw new Error('arena-conclusions addProposal: observation обязателен');
    const conclusion = new ArenaConclusion({
      theme,
      observation,
      evidence,
      proposedFix,
      expectedEffect,
      arenaRunId: this.arenaRunId,
    });
    this.proposals.set(conclusion.id, conclusion);
    this.order.push(conclusion.id);
    return conclusion.id;
  }

  /** Инстанс критикует чужое предложение. refuted — опровергает ли crítica. */
  critique({ instanceId, targetProposalId, reason, refuted } = {}) {
    if (!instanceId) throw new Error('arena-conclusions critique: instanceId обязателен');
    if (!targetProposalId) throw new Error('arena-conclusions critique: targetProposalId обязателен');
    const target = this.proposals.get(String(targetProposalId));
    if (!target) throw new Error(`arena-conclusions critique: предложение ${targetProposalId} не найдено`);
    if (String(targetProposalId) === String(instanceId)) {
      throw new Error('arena-conclusions critique: нельзя критиковать собственное предложение');
    }
    target.addCritique({ instance: instanceId, reason, refuted });
  }

  /** Выжившие предложения: не опровергнутые críticas. */
  survivors() {
    return this.order.map((id) => this.proposals.get(id)).filter((c) => c.isSurviving());
  }

  /** Склеить повторяющиеся по одной теме выводы со счётчиком повторов. */
  mergeDuplicates() {
    const byTheme = new Map();
    for (const id of this.order) {
      const c = this.proposals.get(id);
      const key = c.theme.trim().toLowerCase();
      if (!byTheme.has(key)) byTheme.set(key, []);
      byTheme.get(key).push(c);
    }
    const merged = [];
    for (const [, group] of byTheme) {
      if (group.length === 1) {
        merged.push(group[0]);
        continue;
      }
      // Жив, если хотя бы один вариант не опровергнут.
      const surviving = group.filter((c) => c.isSurviving());
      const base = surviving[0] || group[0];
      base.repeatCount = group.length;
      base.refuted = group.every((c) => c.refuted);
      // Объединяем доказательства и crítica всех вариантов.
      for (const c of group) {
        if (c !== base) {
          base.evidence.push(...c.evidence);
          base.critiques.push(...c.critiques);
        }
      }
      merged.push(base);
    }
    return merged;
  }

  /** Данные для оформления выживших выводов как dev-задач (с diff и ссылкой на арену). */
  toDevTaskData() {
    const tasks = [];
    for (const c of this.mergeDuplicates()) {
      if (!c.isSurviving()) continue;
      if (!c.proposedFix) continue;
      const { file, oldText, newText } = c.proposedFix;
      const diff = unifiedDiff(oldText ?? '', newText ?? '', file);
      tasks.push({
        title: `Вывод арены: ${c.theme}`,
        body: this._taskBody(c, diff),
        diff,
        file,
        links: c.arenaRunId ? [`#арена ${c.arenaRunId}`] : [],
      });
    }
    return tasks;
  }

  _taskBody(c, diff) {
    const evLines =
      c.evidence
        .map((e) => {
          const parts = [];
          if (e.file) parts.push(`файл: ${e.file}`);
          if (e.line != null) parts.push(`строка: ${e.line}`);
          if (e.command) parts.push(`команда: ${e.command}`);
          if (e.output) parts.push(`вывод: ${e.output}`);
          if (e.quote) parts.push(`цитата: ${e.quote}`);
          return `- ${parts.join('; ')}`;
        })
        .join('\n') || '—';
    const critiques =
      c.critiques.map((cr) => `- ${cr.instance}: ${cr.reason} (опровержение: ${cr.refuted})`).join('\n') || '—';
    return [
      `## Вывод арены: ${c.theme}`,
      ``,
      `**Наблюдение.** ${c.observation}`,
      ``,
      `**Доказательства** (разбор раунда арены ${c.arenaRunId ? `#арена ${c.arenaRunId}` : ''}):`,
      evLines,
      '',
      `**Предлагаемая правка.** Файл: ${c.proposedFix?.file || '—'}`,
      '',
      '```diff',
      diff,
      '```',
      '',
      `**Ожидаемый эффект.** ${c.expectedEffect || '—'}`,
      '',
      `**Повторов по теме.** ${c.repeatCount}`,
      '',
      `**Критика инстансов:**`,
      critiques,
      '',
      `Статус: выжило после сессии выводов (не опровергнуто). Оформляется как dev-задача с diff и ссылкой на прогон арены.`,
    ].join('\n');
  }

  toJSON() {
    return {
      arenaRunId: this.arenaRunId,
      proposals: this.order.map((id) => this.proposals.get(id).toJSON()),
      survivors: this.survivors().map((c) => c.id),
      merged: this.mergeDuplicates().map((c) => c.id),
    };
  }
}

export { unifiedDiff };

export default {
  ArenaConclusion,
  ReviewEvidence,
  ArenaConclusionsSession,
};
