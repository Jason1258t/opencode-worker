# Ordinary attempt evidence in the isolated local review profile

Run the signed-pair workflow against its pinned Pack source. The controller checks the ordinary contract and bounded brief, then uses ordered exact admission. Both claim paths use the exact revision read with the bounded brief. Only a local code review is eligible. The compatibility runner, scheduler and production tracker retain their existing behavior.

The fixture starts with a pending Store row from an isolated Pack HTTP server. Worker.nextReady holds it until the ordinary tool probe succeeds. Worker.launch reads the queued revision, reserves a finite local quota and calls Instance.start. The instance builds the attempt and publishes the snapshot before the fixture executor requests the exclusive Pack grant. A second launch of the stale selection cannot enter that executor. Worker.reconcile releases the quota on the fixture path without usage data. The provider catalog and tool response are synthetic. The test constructs the isolated Worker with a temporary credential, binds recovery before the first tick and replaces the executor transport. The inherited tick chooses and launches the attempt. A second tick reconciles its result and holds terminal delivery until a report exists. The daemon polling loop remains outside this check. The native container and the three-user hosted service both run the standard runner.

The fixture uses Worker.reconcile. The default fixture supplies a terminal unit observation, result file and checklist. Worker records its own ordinary release hold on completed runs. The hold stays intact. A controller statement confirms local finalization and absence of competing rows in the single private Store. It cannot certify acceptance. A separate observer creates a short-lived signing key, supervises a fixed local edit without model credentials, verifies the exact change and compares the saved artifact with its report in the disposable Pack database. The signed witness statement retains the small checked artifact, so changing the working copy cannot replace the recorded evidence. The test reopens Store, the evidence ledger and completion outbox before delivery and after a dropped reply.

The default runner is fixed test code. The default process test does not establish separate OS identities. No fixture establishes production key provisioning, a real model run or monitoring of arbitrary external effects. The isolated profile has no push or deploy requirement. Do not mount this adapter on a live scheduler. Controllers sharing a Pack database must all use its v3 admission gate. Independent Pack deployments, older binaries, production observer custody and real deployment authorization remain outside the proof. Missing evidence leaves the card unchanged.

The local success case reaches manual review. A handoff or a definitive local validation failure can return to todo only when the observer independently sees the matching incomplete output with no pending delivery. The failure label is fixture-specific. A mismatch holds. Revocation wins before delivery and during a suspended POST. After commit, revocation reads the historical decision even if the original response was lost. A newer generation queued while a signed POST is suspended fences that POST. Its execution remains blocked until the revoked prior attempt has independently verified terminal evidence. Neither path retries execution.

## Durable local reservation

The isolated controller supplies its stable principal at start and opens `openOrdinaryReservations(store, client, { tracker, principal })` on its private Store. The grant transaction records the branch, principal and quota identity. Before launch returns, the attempt may still lack its quota link. The controller therefore reads reservations by queue ID and attempt number before admission and again at grant. Preparation requires the same reservation, matching attempt link and a released or settled state. An attempt admitted without a reservation must still have none. An unresolved terminal lock also freezes quota rows for that queue ID. A principal selects a local partition. Pack authenticates the actual caller independently. Rows without a saved scope cannot authorize a new send.

After restart, `candidates()` returns claim IDs with a granted start, a terminal result and no reservation. Call `prepare(claim)` to check the stored receipt, local outcome and any quota reservation. The controller reads the current start and the latest visible report between two matching Pack fences. Missing evidence, a changed fence or local cancellation leaves the attempt unreserved. A report digest on its own does not establish acceptance. The independent witness must still verify the artifact and report before delivery. Two connections preparing the same claim share one completion ID and the original evidence lifetime.

An immediate SQLite transaction rechecks the full queue and immutable attempt result before sealing the controller record. While unresolved, database triggers block insertion, replacement, update or deletion of the reserved task across connections, including an older scheduler connection. The duplicated queue identity and status in JSON must match the indexed row. Other consistent task IDs remain available. No database transaction spans network I/O.

The reservation itself is the ordinary outbox. Provide the controller's temporary Ed25519 signing key as `signingKey` for preparation. The same SQLite transaction saves the exact payload, signature and send permit. A signing failure rolls back the reservation. Recovery uses the stored bytes without the private key.

The isolated client requires `signedEvidence: true` and the v3 capability `signed-pair-v1` before start. The controller relays the unchanged signed witness statement using `publishEvidence(binding, 'witness', envelope)`. Call `resume(claimIdentity)` to submit the stored controller statement through the same Pack route. Pack checks both signatures in its own ledger. The witness signs independently. An interrupted acknowledgment or missing witness leaves the permit unused. A retry republishes only identical evidence. Before consuming the permit the controller checks the exact binding, invocation, outcome, report when required and earlier expiry of the two statements. Pack remains responsible for authorization and the final transaction. The paired fixture opts into this route on loopback. Existing installations have no such grant.

On delivery the controller reconstructs the exact intent from the private Store. A new reservation creates one send permit in the same transaction. One connection consumes it after checking the pair and before the terminal request. Delivery and resolution require SQLite autocommit so an outer rollback cannot restore a consumed permit or undo a stop. Concurrent calls, legacy rows without a permit and restarts after consumption can only read the receipt or finish an already requested revoke. Even a crash before sending requires explicit resolution if no receipt exists. A successful response also requires receipt readback. The decision and lock release are one SQLite update.

Use `pending()` to recover the original record after restart. Never renew the evidence lifetime. Only the exact sealed intent can use `deliver`. Call `resolve(claimIdentity)` to read back the exact Pack receipt. For cancellation, call `resolve(claimIdentity, { cancel: true })` before updating the local task. This persists the stop before sending the ordered revoke. An unknown reply keeps the lock and prevents new delivery after a stop. A later resolve reads back the control state and exact receipt. A verified commit or independently confirmed stop releases the terminal reservation. Revocation alone never proves that execution did not start. Expiry alone cannot release it. A claim from a different Store is subject to the same Pack admission transaction.

## Disposable Linux boundary

Run `bash test/ordinary-linux-pair.sh /absolute/path/to/pack-checkout` from the worker root. Each case uses the tracked worker HEAD and pinned Pack HEAD in a fresh container with no host mounts, no external network, a read-only root and a temporary filesystem. Only the bootstrap can switch identities. Controller, observer and fixed editor use distinct numeric UIDs. Both signing keys are generated after the corresponding privilege drop. The editor must fail to read the queue, Pack database and observer marker. The observer reads the isolated Pack database but cannot open it for writing or read the queue. The controller cannot read the observer marker. The test HTTP fixture uses synthetic identities on loopback. This is a filesystem and signing boundary for fixed code, not authorization for untrusted workloads.

Run `bash test/ordinary-linux-native.sh /absolute/path/to/pack-checkout /path/to/opencode-linux-arm64.tar.gz` for the native case on ARM64. On AMD64 use the x64 archive. CI downloads the architecture-specific OpenCode 2.6.6 release before isolation. The script checks its pinned SHA-256 before extraction. Inside the container, the controller sends the Instance input directly to the editor over private IPC. The editor remaps the local paths, clones the pinned fixture bundle and runs the unmodified `runner.mjs` with a temporary environment file. Its tracker endpoint is a one-use loopback adapter. The editor receives no Pack credential. The witness receives no adapter token. Only a read of the bounded queued brief and an exact start request are accepted. That request triggers the controller's v3 exclusive start and a readback. A changed queue ID consumes the adapter without calling Pack. Replays are refused. This adapter assumes one dedicated editor process per grant and is test-only.

At each model request the observer checks the live runner command, parent PID, UID and kernel start time through /proc. The observer reads the runner output and the resulting workspace after process exit. It checks the session and queue provenance and serves the loopback model fixture. Three requests drive read, write and completion. The observer checks the resulting edit and report independently. The controller checks the source commit and preservation of the uncommitted input. The model responses and terminal unit observation remain synthetic.

The observer first confirms visibility of the editor PID in /proc and checks its UID, effective capabilities and no-new-privileges flag. It checks for remaining editor processes at exit and again before signing. In the `residual` case an extra process under the editor UID prevents a signature. These snapshots assume a dedicated PID namespace and a single launcher. They cannot establish continuous process supervision on a shared host.

## Acceptance of a bounded local edit

The disposable issue has one explicit criterion. In fixed cases only the export in value.js may change from 1 to 2. Every case creates a temporary Git repository and reads the committed input through ordinaryWorkspace despite a dirty working copy. The witness verifies the exact change, the saved review and its report. It reads the current start, consumed launch, controller record and checklist from Pack in read-only mode. It signs a separate approval bound to the receipt, invocation, commit, artifact digest, report and criterion. The fixture operator can mark that item only after a fresh signature and a second database check. The signature covers issuance and expiry with a ten-second limit. The isolated Pack adapter verifies it under an immediate SQLite transaction and stores the single-use receipt with the checklist change. It rejects a superseded report even if the new text is identical. A dropped response is resolved by reading the receipt and item after restart. An extra item before approval or before the write prevents marking. A foreign lease blocks the write even at the same task revision. The witness rechecks the completed criterion and artifact before its terminal signature.

In fixed cases before dispatch, the isolated Pack database pins the queue attempt, invocation, Git commit and expected artifact digest independently of the submitted review. The temporary operator posts the signed ticket to the Pack reconciliation-check route. Pack rechecks the signed operator receipt and the exact artifact when the pair is assembled and at terminal commit, even after restart. Worker and runner identities cannot mark the item through this operation. The witness reads the recorded signature and exact scope before signing the terminal statement. No production endpoint, human editing restriction or general acceptance policy is installed.

The variable, native container and hosted four-service cases admit a four-digit even value chosen after launch. Pack pins a third public key before dispatch instead of a result hash. A disposable operator process checks the witness signature, reads the saved artifact and Pack report, and independently checks the exact file, input hash, output hash and allowed syntax without executing the edit. The operator signs once and exits. In Docker it runs as UID 10484 with no queue access or Pack write access. The controller relays the countersignature using a fixture operator identity. Changing the artifact after witness approval leaves the item unmarked and the task in doing. This tests a machine criterion and separate signing processes. It does not establish human acceptance or independent provisioning on a shared host.

## Publication from the isolated queue

Worker.publishSnapshot reads the private Store before admission and after Worker.reconcile. TfcPlansTracker sends the snapshots to the disposable Pack server under the fixture controller identity. The test reads back the current slot, provider and attempt, then checks the terminal history and empty slots. A conflicting provider leaves the fixture queued without a launch grant. Model availability, host diagnostics and controller authorization are fixture inputs. The competing scheduler used for race injection still publishes a constructed snapshot. This test does not grant production publication authority.

## Shared launch across scheduler databases

The isolated client requires ordered control plus exclusive launch (v3). A local intent precedes start. The controller persists the exact start receipt before requesting a one-use execution grant bound to the independent observer invocation. The start response may be recovered by reading its receipt. A grant must be acknowledged directly and saved with the still-current local attempt before the brief leaves the controller. An ambiguous grant is a hold even after restart. Never reuse a receipt as permission to execute.

The controller can revoke an unused grant. For a consumed grant, revocation settles cancellation ordering only. The Pack ledger must separately confirm both signed terminal observations before releasing a revoked grant. The test exercises this through the isolated in-process ledger. A successful terminal transaction releases the shared reservation atomically. No timeout or queue generation change grants access by itself.

## Retained unit in hosted Linux CI

The pull request lifecycle job runs an additional ordinary attempt against the pinned Pack checkout. The fixture uses the existing user manager, a disposable Store and a fixed editor. Only this fixture opts in to retained execution through Executor and TrustedUnitLifecycle. It binds the receipt, observer invocation and editor source digest before launch. The observer separately queries systemd, checks the live command against /proc and releases the editor only for the matching invocation. It verifies clean exit and process absence before reading the edit. Worker.reconcile reads the unit and runner result, finalizes the attempt and cleans up the unit. The signed statement retains the unit name, invocation ID, PID and monotonic start timestamp across ledger restart.

The service test uses one hosted user. It establishes lifecycle behavior only. The separate container test establishes UID separation and runs OpenCode. The hosted three-user case below combines them with a separate system manager adapter. The production runner and its service settings are unchanged.

## One hosted attempt with separate identities

The signed-pair job also runs test/ordinary-hosted.sh on a disposable GitHub-hosted Ubuntu VM. The script reuses the verified archive and stages only tracked code. It refuses occupied numeric IDs. It creates no login accounts. The fixed setpriv launcher clears supplementary groups and drops to numeric IDs before starting Node. Both observers check the launcher arguments and actual Node command, numeric IDs and zero effective capabilities in /proc. A fixed shell harness launches transient system services and stops the editor only after checking its exact invocation and exited state. The worker controller (10481) and witness (10482) independently read successive observations of the exact unit published by the CI harness outside their write paths. Both require the sequence to advance during each read and verify the live process through /proc. The system bus stays outside the roles. The editor (10483) receives the bounded input, the temporary model capability and a single-use adapter token for this queue entry. Its system service has a read-only system, a private network shared with the witness and verified by namespace ID and no access to the controller database or the checked D-Bus, systemd, Docker and containerd sockets under /run.

The controller saves the real launch identity through TrustedUnitLifecycle. The witness verifies the live command, UID and invocation before releasing the edit. The controller publishes the Instance input and pinned fixture bundle in a temporary directory shared only with the editor. Its Unix socket carries the one-use admission protocol across private network namespaces. The witness checks that it cannot read the token file. The editor checks both invocation identifiers before spawning the standard runner. Its exact claim triggers a fresh controller check of the running service before the Pack v3 start. A loopback relay in the editor service connects only to that socket.

The witness verifies the runner command, parentage, UID and kernel start time on each of the three OpenCode model requests. It checks service exit, absence of editor processes, session provenance, workspace and artifact. The controller checks the service output against the witness observation before copying its result into the private attempt directory for Worker.reconcile. The same signed statement must retain both the service identity and isolation evidence. The Pack transaction, reservation restart and response-loss checks use that same attempt.

The operator service (10484) receives its own Unix socket and private network. The editor and witness cannot open the operator directory. The operator reads the witness public identity directly from its file and independently compares the report with the editor output, session provenance, queue ID and stopped systemd invocation. It has no write access to Pack and no read access to the queue or admission token. Before forwarding the countersignature, the controller waits for the harness to confirm successful exit of that exact operator invocation. The one-file criterion admits a value chosen after launch. The provider, operator, service transport and isolated controller remain test infrastructure.

## Recovery on the scheduler tick

Only the isolated OrdinaryRecoveryWorker subclass binds a controller to a Store and tracker. Worker.tick runs its recovery inside the serialized delivery recovery phase, after local reconciliation and before dispatch. One eligible claim can be prepared per tick. The next tick publishes the saved statement and requires the independent proof before consuming the send permit. A paused queue, stopping worker or ambiguous selection holds recovery. A pause observed during publication prevents permit consumption. An already dispatched request still needs receipt resolution. On restart a pending reservation needs no signing key. An absent receipt after permit consumption never authorizes another write.

The paired test constructs a fresh Worker subclass with a separate SQLite connection, an empty environment and disposable host and provider probes. The inherited tick and two-slot dispatch plan select an unrelated pending row for the main slot during recovery. The test records the selection at launch without starting another executor. A global pause must prevent both selection and terminal submission. The standard daemon does not instantiate this subclass. The witness, operator approval and report still arrive outside the scheduler.

## Evidence for returning an incomplete attempt

For partial and failed local edits, the witness reads the actual report and unfinished checklist item from the disposable Pack database. It signs the remaining item, reason and artifact only after validating the exact outcome and checking that no approval was recorded. A new report with identical text or a checked item prevents a terminal statement. The controller retains its reservation while the outcome is unresolved.

In the variable profile the operator verifies the witness request, the saved controller signature and outcome, the open criterion and the actual unsuccessful edit. It countersigns the complete ordinary-remainder-v1 scope. Pack rechecks that signature at terminal commit. The controller and witness cannot substitute a successful checklist approval for this decision. These bounded cases cover a local validation failure and an explicit handoff with no pending delivery.

## Изолированная проверка TaskService v3 (#1089)

В рабочем дереве сервера нужна реализация адресного допуска #1090. Проверка запускается из корня Worker.

```sh
OCW_TEST_TASK_V3=1 OCW_PACK_DEV_MODULE=/absolute/path/to/pack-server/lib/dev.mjs node --test test/ordinary-evidence-pack-proof.mjs
```

В сценариях с парой подписей планировщик проверяет провайдера до записи намерения.
Контроллер требует admittedLaunch=invocation-v1 и signed-pair-v1. Запускающий передаёт одинаковые
параметры в start, start-receipt при потере ответа и reconcile-launch после сохранения квитанции.
Только совпавшее разрешение допускает выполнение. inspect-start служит для сверки после перезапуска.

Стенд соединяет роли в памяти, использует временные ключи и SQLite, заменяет HTTP-обвязку OCW
локальным адаптером и моделирует исключение конкурентов. Снимок и журнал читает прежний тестовый
трекер. Проверки без пары ключей используют транспорт PR82. Отдельная приёмка #1082 и #1090
требуется для границ процессов, WSS, блокировки до commit и доставки отчёта. Демон этот режим не включает.

## Сверка после потери ответа reconcile-launch

Если после записи старта соединение оборвалось или версия изменилась, оставьте попытку на ручной
сверке. Повторно отправлять запуск, расходовать разрешение, возвращать задачу в очередь или
переводить её в завершённые по результату этой проверки нельзя. Даже отказ после расхода
разрешения не доказывает откат. Для #1082 нужны независимые свидетельства исполнения и результата.

Оператор берёт согласованные резервные копии SQLite Worker и Pack с учётом WAL, фиксирует момент
каждой копии и сверяет UUID очереди и номер попытки. Диагностика работает без сети и ключей.
Последний аргумент можно опустить, тогда удалённое состояние остаётся неизвестным.

```sh
node ordinary-launch-diagnostics.mjs /copies/queue.db "$QUEUE_UUID" "$ATTEMPT" /copies/dev.db
```

| Поле   | Значение       | Что подтверждено на момент копирования                              |
| ------ | -------------- | ------------------------------------------------------------------- |
| local  | intent-only    | Есть намерение, локальная квитанция старта отсутствует              |
| local  | receipt-only   | Квитанция старта сохранена, локальной фиксации права исполнения нет |
| local  | grant-recorded | Локальная фиксация согласуется с записью попытки                    |
| remote | consumed       | Pack израсходовал разрешение для этой попытки и invocation          |
| remote | unused-at-copy | В копии Pack расход не зафиксирован. Это не разрешение на повтор    |
| remote | mismatch       | Привязка не совпадает. Проверьте происхождение копий                |
| любое  | unknown        | Доказательств недостаточно                                          |

Сочетание `receipt-only` и `consumed` возможно при потере ответа. Факт исполнения остаётся
`execution=unknown` даже при локальной фиксации. Диагностика не изменяет статус или право запуска.

Если несколько выполняемых задач занимают один слот, воркер публикует
`admissionConflict=ambiguous_running` с пустыми текущими назначениями и отказывает в допуске.
Если конфликт появился при ожидании ACK, воркер отправляет исправленный снимок. Уже доставленный
снимок может оставаться видимым до его замены. Поэтому проверка исключения конкурента на сервере
нужна и при старте, и при расходе разрешения, и при фиксации результата.

## Резерв запуска и отзыв (#1105)

В изолированном контроллере чтение карточки предшествует резервированию. При ошибке чтения
слот остаётся свободен. Перед отправкой контроллер повторно проверяет назначение и в одной
транзакции сохраняет намерение и резерв задачи, очереди и слота. После отправки отсутствие
квитанции не доказывает отсутствие запуска. Резерв сохраняется при рестарте, без освобождения
по времени. Старые намерения без отдельного резерва требуют сверки перед новыми запусками.

До локальной выдачи вызов `stopOrdinaryLaunch(store, client, { principal, claimIdentity, invocation })`
фиксирует запрет в SQLite. Запрет во время чтения исключает отправку с той же привязкой.
Поздний ответ не проходит проверку внутри транзакции выдачи. Если нет точной квитанции старта,
контроллер оставляет резерв до ручной сверки. После выдачи требуется отдельное подтверждение
остановки у супервизора. При наличии резерва завершения используется `resolve(claim, { cancel: true })`.

Для раздельного отзыва клиент требует `revokeOutcome=terminal-launch-v1`, совпадение claimIdentity,
invocation и обеих частей ответа. При `terminal=revoked` действуют следующие правила.

| Ответ и состояние запуска                    | Действие                                          |
| -------------------------------------------- | ------------------------------------------------- |
| revoked / unused                             | Освободить только ещё не выданный локально резерв |
| stop-pending / consumed                      | Сохранить резерв до подтверждения остановки       |
| stopped / stopped                            | Освободить после независимого подтверждения Pack  |
| Неизвестный, противоречивый или старый ответ | Удерживать резерв                                 |

После потери ответа контроллер читает состояние отзыва и точную квитанцию завершения.
При победе завершения используется проверенная историческая квитанция. Статус карточки
автоматически не откатывается. Изолированная база не исключает стороннего исполнителя
на другом хосте. Единый владелец права запуска и защита супервизора остаются в #1082.

## Интеграционная проверка v3

Проверки `ordinary-evidence.yml`, `trusted-unit-lifecycle.yml` и `task-service-v3.yml` закрепляют
одну ревизию сервера `2cac59f20334e4d55fd71043a2b057ebc3a2cc6d`. Сценарии Linux сверяют полный SHA
до запуска. Только отдельная проверка адресного протокола включает `OCW_TEST_TASK_V3=1`
вместе с `OCW_EXPECT_REVOKE_OUTCOME=1` и `OCW_EXPECT_LEGACY_RESERVATION=1`.
Изолированный HTTP-адаптер не подтверждает эксплуатационное исключение конкурентов.
Строгий режим панели включается отдельно через `strictDirectPanel`, по умолчанию false.

## Проверки старых писателей при резерве запуска

Сценарии lease-race, new-claim и потери ответа разрешения совместимы с Pack,
который запрещает старым писателям менять назначение при активном резерве.
При наличии защиты тест требует раннего отказа и неизменности карточки.
На прежнем Pack сохраняется проверка фактически изменённого назначения.

Для проверки протокола после фактической подмены helper `test/ordinary-adversarial-write.mjs`
сохраняет SQL триггеров одноразовой SQLite, временно убирает только её launch guards,
вносит подмену и восстанавливает схему до продолжения запроса или чтения свидетелем.
Этот helper импортируется только тестами. Рабочие обработчики и триггеры не меняются.
Проверка отклонения старой квитанции сохраняется для обеих версий.

При независимом прогоне задайте `OCW_EXPECT_LEGACY_RESERVATION=1` для Pack с защитой
или `0` для прежней версии. Несовпадение схемы и ожидаемой версии вызывает отказ теста.
Привязки CI этой адаптацией не изменяются.

## Bounded invocation factories

The TaskService client accepts the legacy `freellmapi/ordinary-local-code-v1` invocation pair
and the exact `main|freellmapi` with `bounded-docs-review-v1` pairs. No other invocation scope
is accepted. Reconciliation and admission factories keep their legacy defaults; a caller must
explicitly supply the bounded executor/profile and a frozen nonempty `admissionNote`.
The note is sent unchanged in start, inspect and consume so the independent authority can
recompute the canonical request digest from its enrolled descriptor. A known receipt is not
physical launch permission.

These factories make no process launch or producer call. The existing admission helper persists
its exact receipt before consume and holds if persistence or receipt matching fails. An ambiguous
consume never becomes permission. The outer controller still owns the durable budget/intent,
supervisor reservation, genuine independent permit producer and ordered cancellation. The root
supervisor is the only physical launcher. A second launcher or legacy runner fallback is forbidden.
The client allowing a pair does not prove that the installed server authorizes it; unsupported
server policy or missing producer keeps the route not-ready. No source factory enables polling,
model readiness probes, production enrollment or a live canary.

The shared bounded model factory consumes an exact executor/profile/model/transport descriptor
and the loopback address created by the existing root model.sock bridge. It emits one provider,
one model and one inference credential environment name. Main uses NVIDIA; Free uses its exact
approved profile alias. Both keep read/edit only, an isolated HOME, no MCP and no ambient publisher,
tracker, SSH or proxy credentials. The passive transport ledger observes that same loopback bridge;
there is no new external upstream endpoint or independent launcher. A bridge address's syntax is
not evidence of root custody or free eligibility. The root-enrolled CLI remains CI-only: its
custody, disposable-proof and single-use checks are unchanged. Production enrollment and budget
enforcement remain requirements of the supervisor integration before runtime readiness.

The shared bridge applies the same local resource limits to both factories: at most12 physical
exchanges including SDK retries, at most1250 requested output tokens per exchange and15000
reserved output tokens per attempt,128KiB request bodies,256KiB response bodies and140 seconds.
Multiplicity fields n/best_of must be absent or1. Each physical exchange durably reserves its full requested output allocation before dispatch.
Failures and missing usage do not refill it. Reopening its ledger preserves the original deadline
and reservations. Local pre-dispatch refusals are separate from physical provider calls.
These are local request/output/time caps, not proof of total input tokens, upstream billing or
provider remaining. Reported input/total usage and unknown usage remain separate observations.
A durable exclusive marker refuses any second bounded model session in the same attempt directory,
even after a startup failure, close or process crash; it is never removed by session cleanup.
The parent root grant and single-use runner enrollment also prohibit a replacement attempt
from resetting an uncertain attempt's budget. A model factory or writable runner ledger cannot
attest independent root custody, effect, a canonical consume or terminal permission.

The12-call cap measures the Worker's physical exchanges with its existing model bridge. For
FreeLLMAPI this is the worker→gateway boundary: the gateway can make internal upstream attempts.
It is not proof of at most12 gateway→provider sends or15000 aggregate upstream output tokens.
The gateway's existing attempt trace must be assessed separately by request identity and ordinal;
a trace iteration alone does not prove dispatch, and its final request row must not be added as
another upstream call. A named profile holds its model chain without default fallback, but its
name alone proves neither paid-route exclusion nor a single provider key or attempt. Free-only
eligibility and the exact installed profile/key/model binding remain operator inputs. Do not send
invented no_fallback/max_retries options or generate a probe to fill these observations.
