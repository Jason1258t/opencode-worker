/**
 * Арена итеративного улучшения: несколько участников улучшают свои решения
 * в раундах, победитель определяется правилами приёмки — без голоса модели и без человека.
 *
 * Каждый раунд:
 *   1. Разбор — участник читает решения соперников (только чтение) и расписывает
 *      дефекты, находки и то, что стоит перенять, — с доказательствами
 *      (файл, строка, команда, вывод). Своё решение он не разбирает.
 *   2. Улучшение — участник правит своё решение: закрывает дефекты, переносит находки соперников.
 *   3. Приёмка — ветка участника проходит контур приёмки (#696): все тесты и юзкейсы,
 *      включая e2e; вердикт по каждому пункту. Пункт без доказательства — unverified.
 *
 * Раунды повторяются до arenaMaxRounds или пока решения не перестают меняться.
 * Победитель: решение, прошедшее приёмку полностью; при равенстве — меньше токенов и времени.
 * Если никто не прошёл — задача возвращается в «Надо» с выводами.
 *
 * Нет внешних зависимостей — только встроенные модули Node.
 */

import { createHash } from 'node:crypto';

export const ARENA_MAX_ROUNDS_DEFAULT = 3;

/** Вердикты контура приёмки. */
export const VERDICT = Object.freeze({
  passed: 'passed',
  failed: 'failed',
  unverified: 'unverified',
  skipped: 'skipped',
});

/** Составная часть разбора чужого решения с доказательствами. */
export class ReviewEvidence {
  constructor({ file, line, command, output, detail } = {}) {
    this.file = String(file ?? '');
    this.line = line !== undefined ? Number(line) : null;
    this.command = String(command ?? '');
    this.output = String(output ?? '');
    this.detail = String(detail ?? '');
  }
}

/** Разбор чужого решения: дефекты, находки, что перенять — с доказательствами. */
export class Review {
  constructor({ defects = [], findings = [], adopt = [] } = {}) {
    this.defects = Array.isArray(defects) ? defects.map((d) => new ReviewEvidence(d)) : [];
    this.findings = Array.isArray(findings) ? findings.map((f) => new ReviewEvidence(f)) : [];
    this.adopt = Array.isArray(adopt) ? adopt.map((a) => new ReviewEvidence(a)) : [];
  }

  /** Есть ли хотя бы одно доказательство (пустой разбор — unverified). */
  hasEvidence() {
    return [...this.defects, ...this.findings, ...this.adopt].some((e) =>
      Boolean(e.file || e.command || e.output || e.detail),
    );
  }

  toJSON() {
    return {
      defects: this.defects.map((d) => ({
        file: d.file,
        line: d.line,
        command: d.command,
        output: d.output,
        detail: d.detail,
      })),
      findings: this.findings.map((f) => ({
        file: f.file,
        line: f.line,
        command: f.command,
        output: f.output,
        detail: f.detail,
      })),
      adopt: this.adopt.map((a) => ({
        file: a.file,
        line: a.line,
        command: a.command,
        output: a.output,
        detail: a.detail,
      })),
    };
  }
}

/** Результат одного участника в одном раунде. */
export class RoundResult {
  constructor({ participant, solutionId, review, improved, tokens, timeMs, accepted } = {}) {
    this.participant = String(participant ?? '');
    this.solutionId = String(solutionId ?? '');
    this.review = review instanceof Review ? review : new Review(review);
    this.improved = Boolean(improved);
    this.tokens = Number(tokens ?? 0);
    this.timeMs = Number(timeMs ?? 0);
    this.accepted = Boolean(accepted);
  }
}

/** Итоговый результат арены. */
export class ArenaResult {
  constructor({ rounds = [], winner = null, verdict = VERDICT.failed, reason = '', config } = {}) {
    this.rounds = Array.isArray(rounds) ? rounds : [];
    this.winner = winner;
    this.verdict = verdict;
    this.reason = String(reason ?? '');
    this.config = config || {};
  }

  toJSON() {
    return {
      rounds: this.rounds.map((r) => ({
        round: r.round,
        participants: r.participants.map((p) => ({
          participant: p.participant,
          solutionId: p.solutionId,
          review: p.review.toJSON(),
          improved: p.improved,
          tokens: p.tokens,
          timeMs: p.timeMs,
          accepted: p.accepted,
        })),
      })),
      winner: this.winner,
      verdict: this.verdict,
      reason: this.reason,
      config: this.config,
    };
  }
}

/**
 * Проверить, изменилось ли решение по сравнению с предыдущей версией.
 * Сравнивает по идентификатору решения и его содержимому (хэш).
 */
export function solutionChanged(current, _previous) {
  const cHash = hashValue(current.content ?? '');
  const pHash = hashValue(_previous?.content ?? '');
  return cHash !== pHash;
}

/** Хэш значения для сравнения решений. */
function hashValue(value) {
  return createHash('sha256')
    .update(String(value ?? ''))
    .digest('hex')
    .slice(0, 16);
}

/**
 * Создать арену.
 *
 * Параметры:
 *  - maxRounds — предел раундов (по умолчанию ARENA_MAX_ROUNDS_DEFAULT);
 *  - judgeFn — функция контура приёмки (#696): (solution) => { verdict, reason, tokens, timeMs };
 *    возвращает вердикт passed/failed/unverified/skipped и затраченные ресурсы.
 */
export function createArena({ maxRounds = ARENA_MAX_ROUNDS_DEFAULT, judgeFn } = {}) {
  if (!Number.isInteger(maxRounds) || maxRounds < 1) throw new Error('arena maxRounds: целое число >= 1');
  if (judgeFn !== undefined && typeof judgeFn !== 'function') throw new Error('arena judgeFn: функция');

  const rounds = [];

  /**
   * Один раунд арены. Каждый участник читает решения соперников, пишет разбор,
   * улучшает своё решение и проходит контур приёмки.
   *
   * Параметры:
   *  - participants — массив { id, name };
   *  - solutions — Map solutionId → { participantId, content, tokens, timeMs };
   *  - reviewFn — опционально: (participantId, opponentSolutions) => Review;
   *    по умолчанию — пустой разбор без доказательств (unverified).
   *  - improveFn — опционально: (participantId, solution, reviews) => { content, tokens, timeMs };
   *    по умолчанию — решение не меняется.
   *
   * Возвращает { round, results: [RoundResult], changed: boolean }.
   */
  async function runRound({ participants, solutions, reviewFn, improveFn } = {}) {
    if (!Array.isArray(participants) || participants.length < 2)
      throw new Error('arena.runRound: нужно не менее двух участников');
    if (!(solutions instanceof Map)) throw new Error('arena.runRound: solutions должен быть Map');

    const roundNumber = rounds.length + 1;
    const results = [];
    let changed = false;

    for (const participant of participants) {
      const ownSolution = solutions.get(participant.id);
      if (!ownSolution) continue;

      // 1. Разбор: читаем решения соперников (только чтение), пишем разбор с доказательствами.
      const opponentSolutions = new Map();
      for (const [id, sol] of solutions) {
        if (sol.participantId !== participant.id) opponentSolutions.set(id, sol);
      }

      let review = new Review();
      if (typeof reviewFn === 'function') {
        try {
          const r = await reviewFn(participant.id, opponentSolutions);
          review = r instanceof Review ? r : new Review(r);
        } catch {
          review = new Review();
        }
      }

      // Пункт без доказательства — unverified, а не пройден.
      const hasEvidence = review.hasEvidence();

      // 2. Улучшение: правим своё решение, закрываем дефекты, переносим находки соперников.
      let improved = false;
      let newContent = ownSolution.content;
      let newTokens = ownSolution.tokens ?? 0;
      let newTimeMs = ownSolution.timeMs ?? 0;

      if (typeof improveFn === 'function') {
        try {
          const improvedResult = await improveFn(participant.id, ownSolution, review);
          if (improvedResult && improvedResult.content !== undefined) {
            newContent = improvedResult.content;
            newTokens = Number(improvedResult.tokens ?? newTokens);
            newTimeMs = Number(improvedResult.timeMs ?? newTimeMs);
            improved = solutionChanged({ content: newContent }, ownSolution);
            if (improved) changed = true;
          }
        } catch {
          // улучшение не удалось — оставляем решение как есть
        }
      }

      // Сохраняем улучшенное решение.
      solutions.set(participant.id, {
        ...ownSolution,
        content: newContent,
        tokens: newTokens,
        timeMs: newTimeMs,
      });

      // 3. Приёмка: решение проходит контур (#696).
      let accepted = false;
      let verdict = VERDICT.failed;
      if (typeof judgeFn === 'function') {
        try {
          const judgment = await judgeFn({
            participantId: participant.id,
            solutionId: ownSolution.solutionId ?? participant.id,
            content: newContent,
            review,
            hasEvidence,
          });
          verdict = judgment.verdict || VERDICT.failed;
          accepted = verdict === VERDICT.passed && hasEvidence;
          newTokens = Number(judgment.tokens ?? newTokens);
          newTimeMs = Number(judgment.timeMs ?? newTimeMs);
          solutions.set(participant.id, {
            ...solutions.get(participant.id),
            tokens: newTokens,
            timeMs: newTimeMs,
          });
        } catch {
          verdict = VERDICT.failed;
          reason = 'контур приёмки не вернул вердикт';
          accepted = false;
        }
      } else {
        verdict = VERDICT.unverified;
        reason = 'контур приёмки не задан';
        accepted = false;
      }

      results.push(
        new RoundResult({
          participant: participant.name || participant.id,
          solutionId: ownSolution.solutionId ?? participant.id,
          review,
          improved,
          tokens: newTokens,
          timeMs: newTimeMs,
          accepted,
        }),
      );
    }

    const roundEntry = { round: roundNumber, participants: results, changed };
    rounds.push(roundEntry);
    return { round: roundNumber, results, changed };
  }

  /**
   * Выбрать победителя по правилам приёмки:
   *  - решение, прошедшее приёмку полностью (accepted в последнем раунде);
   *  * при равенстве — меньше токенов и времени;
   *  - без голоса модели.
   * Возвращает { winner: participantId | null, reason, scoreboard }.
   */
  function selectWinner() {
    const lastRound = rounds.at(-1);
    if (!lastRound) {
      return { winner: null, reason: 'арена не провела ни одного раунда', scoreboard: [] };
    }

    const accepted = lastRound.participants.filter((p) => p.accepted);
    const scoreboard = [...lastRound.participants]
      .sort((a, b) => {
        const aPassed = a.accepted ? 0 : 1;
        const bPassed = b.accepted ? 0 : 1;
        if (aPassed !== bPassed) return aPassed - bPassed;
        if (a.tokens !== b.tokens) return a.tokens - b.tokens;
        return a.timeMs - b.timeMs;
      })
      .map((p) => ({
        participant: p.participant,
        solutionId: p.solutionId,
        accepted: p.accepted,
        tokens: p.tokens,
        timeMs: p.timeMs,
        improved: p.improved,
      }));

    if (accepted.length === 0) {
      return {
        winner: null,
        reason: 'никто не прошёл контур приёмки полностью',
        scoreboard,
      };
    }

    if (accepted.length === 1) {
      return {
        winner: accepted[0].participant,
        reason: `единственный прошедший приёмку: ${accepted[0].participant}`,
        scoreboard,
      };
    }

    // При равенстве — меньше токенов, затем меньше времени.
    const best = accepted.reduce((best, cur) => {
      if (cur.tokens !== best.tokens) return cur.tokens < best.tokens ? cur : best;
      return cur.timeMs < best.timeMs ? cur : best;
    });

    return {
      winner: best.participant,
      reason: `при равенстве по приёмке выбрано по ресурсам: ${best.participant} (токены ${best.tokens}, время ${best.timeMs} мс)`,
      scoreboard,
    };
  }

  /**
   * Провести арену: раунды до maxRounds или пока решения не перестают меняться.
   * Возвращает ArenaResult.
   */
  async function run({ participants, solutions, reviewFn, improveFn } = {}) {
    if (!Array.isArray(participants) || participants.length < 2)
      throw new Error('arena.run: нужно не менее двух участников');
    if (!(solutions instanceof Map)) throw new Error('arena.run: solutions должен быть Map');

    let round = 0;
    let changed = true;
    while (round < maxRounds && changed) {
      const result = await runRound({ participants, solutions, reviewFn, improveFn });
      round = result.round;
      changed = result.changed;
    }

    const winner = selectWinner();
    const verdict = winner.winner ? VERDICT.passed : VERDICT.failed;
    const reason = winner.reason;

    return new ArenaResult({
      rounds,
      winner: winner.winner,
      verdict,
      reason,
      config: { maxRounds },
    });
  }

  return {
    get maxRounds() {
      return maxRounds;
    },
    get rounds() {
      return rounds;
    },
    runRound,
    selectWinner,
    run,
  };
}

export default { createArena, ARENA_MAX_ROUNDS_DEFAULT, VERDICT, Review, ReviewEvidence, RoundResult, ArenaResult };
