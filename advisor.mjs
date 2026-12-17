import fs from 'node:fs';
import path from 'node:path';
import { providerModel as nvidiaProviderModel, catalogId as nvidiaCatalogId, ensureOpencodeModel } from './model.mjs';
import { providerModel as freellmProviderModel } from './freellmapi.mjs';

/** Ведущий отвечает за весь цикл; исполнители получают ограниченные поручения. */
export const advisorInstructions = `Ты ведущий автономной разработки. Сначала прочитай задачу и правила репозитория.
Разбей задачу на ограниченные подзадачи. Для каждой зафиксируй цель, входные данные, разрешённые файлы,
критерии приёмки, зависимости и запрошенный тир: S — сложная архитектура, A — обычная разработка,
B — небольшая локальная правка, C — простая вспомогательная операция.
План — пункты чек-листа dev-задачи: до делегирования зафиксируй его пунктами (dev_check add/edit), по одному
пункту на крупную подзадачу, и отмечай пункт выполненным (dev_check done) сразу после приёмки. По этим пунктам
сайт показывает прогресс работы, поэтому не дроби план на мелочи и не оставляй его в одном абзаце заметки.
Запиши план и классификацию в dev tracker до исполнения. Делегируй реализацию доступным ocw-tier-* через
штатный инструмент subagent. Не передавай model: модель закреплена профилем.
Не запускай вложенные opencode/другие CLI для обхода назначения. Не выполняй всю реализацию сам вместо делегирования. Запускай исполнителей
последовательно, чтобы избежать одновременного изменения общих файлов. Дай каждому фактический worktree,
контекст, границы задачи и критерии приёмки. Не поручай им брать задачи, создавать worktree, коммитить,
сливать, публиковать или менять очередь. Исполнители возвращают изменения, проверки и ограничения.
Блокировку стенда фиксируй только с точной строкой отказа после выполненного вызова инструмента:
«стенд недоступен» без вызова и текста отказа — незавершённая работа, а не итог.
Проверяй diff и результат каждого исполнителя. Ошибка — конкретное повторное поручение с причиной;
не принимай словесный отчёт за доказательство. Если нужного исполнителя нет или он перестал отвечать,
зафиксируй блокировку в tracker и завершись с пояснением; не подменяй его случайной моделью.
Итоговые проверки, документация, выпуск и закрытие задачи остаются твоей ответственностью.
В отчёте перечисли поручения, запрошенные тиры, фактические модели и результаты приёмки.

По итогам прогона арены (#688) ведёт сессию выводов: инстансы предлагают правки скилов и
инструкций независимо, затем критикуют предложения друг друга; выживает то, что не
опровергнуто. Вывод оформляется так: наблюдение (одно предложение), доказательство
(разбор раунда из арены — файл, строка, команда, вывод, цитата из сессии), предлагаемая
правка (файл и текст, diff) и ожидаемый эффект. Выжившие предложения оформляются
dev-задачами с diff и ссылкой на прогон арены; повторяющиеся по одной теме склеиваются
со счётчиком повторов. Ни один файл инструкций не меняется вне отдельной dev-задачи.`;

/** Полное имя модели для профиля исполнителя: провайдер + id каталога. */
function profileModel(selection) {
  if (!selection) return '';
  return (
    selection.fullModel ||
    (selection.provider === 'freellmapi' ? freellmProviderModel(selection.id) : nvidiaProviderModel(selection.id))
  );
}

/** Выбрать одного кандидата тира: объект (старый формат) или первый подходящий из массива.
 * Из массива берёт только кандидата с .ok === true.
 */
function pickSelection(selection) {
  if (!selection) return undefined;
  if (Array.isArray(selection)) {
    const ok = selection.find((c) => c && c.ok === true);
    return ok;
  }
  return selection;
}

/** Добавляет управляемые профили, сохраняя провайдеры, секреты и чужие профили. */
export function ensureAdvisorAgents(config, selections = {}, primarySelection = null) {
  selections ??= {};
  // Каждый доступный профиль должен ссылаться на зарегистрированную модель провайдера.
  for (const selection of [...Object.values(selections).map(pickSelection), primarySelection]) {
    if (selection?.id && (selection.provider ?? 'nvidia') === 'nvidia')
      ensureOpencodeModel(config, profileModel(selection));
  }
  const file = path.join(config.agentHome, '.config', 'opencode', 'opencode.json');
  const data = JSON.parse(fs.readFileSync(file, 'utf8'));
  data.agents ??= {};
  const allowed = [];
  for (const tier of ['S', 'A', 'B', 'C']) {
    const id = `ocw-tier-${tier.toLowerCase()}`;
    const selection = pickSelection(selections[tier]);
    // Удаляем прошлую доступность: недоступный тир не должен наследовать старую модель.
    delete data.agents[id];
    if (!selection?.id) continue;
    allowed.push(id);
    data.agents[id] = {
      mode: 'subagent',
      model: profileModel(selection),
      provider: selection.provider ?? 'nvidia',
      tier,
      description: `Исполнитель запрошенного тира ${tier}. Фактически ${selection.detail}.`,
      system: `Ты ограниченный исполнитель подзадачи ведущего. Отвечай по-русски.
${selection.detail}. Работай только в переданном worktree и в пределах поручения.
Читай AGENTS.md. Не бери dev-задачи, не создавай worktree, не коммить, не сливай, не публикуй,
не закрывай задачу и не меняй очередь. Не делегируй дальше. Верни ведущему изменённые файлы,
результаты проверок и ограничения; при нехватке возможностей сообщи об этом, не расширяй поручение.`,
      permissions: [{ action: 'subagent', resource: '*', effect: 'deny' }],
    };
  }
  const advisorSelection = primarySelection ??
    pickSelection(selections['S']) ?? { id: nvidiaCatalogId(config.model), provider: 'nvidia' };
  data.agents['ocw-advisor'] = {
    mode: 'primary',
    model: profileModel(advisorSelection) || config.model,
    provider: advisorSelection.provider ?? 'nvidia',
    tier: 'S',
    description: 'Ведущий: декомпозиция, классификация, делегирование, приёмка и выпуск.',
    system: advisorInstructions,
    permissions: [
      { action: 'subagent', resource: '*', effect: 'deny' },
      ...allowed.map((resource) => ({ action: 'subagent', resource, effect: 'allow' })),
    ],
  };
  fs.writeFileSync(file, `${JSON.stringify(data, null, 2)}\n`, { mode: 0o600 });
  fs.chmodSync(file, 0o600);
}
