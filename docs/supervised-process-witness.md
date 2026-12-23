# Supervised process witness

`supervised-witness-cli.mjs launch|terminal|readback <admissionId>` is an explicit Linux-only process observer. No service is activated by importing it. It cannot launch, stop, change a unit, certify an effect or change task status. There is no environment override, arbitrary command, root path or injected kernel adapter in the CLI.

The host provisions `/var/lib/ocw-supervised/<32 lowercase hex>/enrollment.json` as root-owned, single-link regular file, mode 0444. Every ancestor is a real root-owned directory without group/other write. The exact JSON keys are `admission,ref,devId,request,managerInvocation,controllerUid,runnerUid,witnessUid,witnessReadGid`. Admission uses the existing `id,project,devId,generation,attempt,version,expiresAt` schema; request keys are `queueId,generation,attempt,project,expectedRev,claimIdentity,executorId,profileId,branch,invocation`. Queue and claim are UUIDs; request invocation is a UUID36 dispatch identity; separate managerInvocation is the actual HEX32 systemd InvocationID, bound to that dispatch by the root supervisor. It is not a runner assertion. Branch is required, nonempty and bounded to 120 characters. Project and profile use existing controller bounds of 48 characters. The manifest binds one immutable attempt and cannot be reused for another scope.

Controller, runner and witness UIDs are positive and distinct. The witness CLI runs as witnessUid; the controller loader runs as controllerUid. The host provisions `witness/` mode 0750, witnessUid:witnessReadGid. The group is dedicated to controller read access: runner must not belong to it. Files are single-link 0640 with the same owner/group. The controller and runner must have no write permission on witness storage. Numeric UID checks alone do not prove group membership or filesystem ACL policy: host enrollment acceptance must independently verify these, protected parent custody and absence of privileged capabilities.

Only `ocw-supervised-<admissionId>.service` is observed, using fixed `/usr/bin/systemctl show` fields. `launch.json` is published with no-replace link and fsync, returning `{ref,devId,launch,request}` only after a fresh live observation. A saved launch file is historical evidence, not `readTrustedLaunch`: admission requires two current protected live reads bracketing remote inspection. The live observation bridge below exposes a freshly observed result; reading the file alone must never authorize admission. Repeated observations cannot replace another invocation. The process must be live, exact PID/InvocationID/cgroup, numeric runner User with DynamicUser=no and boot stable, with populated cgroup v2. `terminal.json` records only a definitive exit from that same invocation after stable empty/gone exact cgroup. Unknown, replaced, cancelled or populated observations hold. A root-provisioned `cancelled` marker holds terminal acceptance.

Success phase `process-exited-success` only permits the controller to await its existing mandatory independent effect receipt; it does not certify checks, delivery, report or absence of side effects. Failure likewise still needs authenticated no-effect evidence before any task return. The synthetic fixture remains separate and unchanged.

Exports `loadSupervisedEnrollment(admissionId,expectedRole)` and `readWitnessFrame(admissionId,name)` provide checked controller reads. There is no production launcher or automatic scheduler wiring here. Deployment, real role custody, supervisor enrollment, the independent effect authority and installed-version acceptance remain separate mandatory work. Rootless source tests cannot establish actual Linux process custody.

## Controller reads

`ref` is an opaque TaskService identifier, bounded to 256 characters without control characters or surrounding whitespace. The witness does not parse a Pack namespace or derive an adapter ID from it. Root enrollment binds `ref` and the numeric reconciliation correlation `devId` explicitly. The existing TFC reconciliation transport may impose its own narrower mapping; this observer does not impose that adapter on SQLite or Supabase consumers. Opaque-ref acceptance is not end-to-end acceptance of those backends.

`supervised-evidence.mjs launch|terminal|effect <admissionId> <checkerId>` runs only as the enrolled controller UID. The command reads the protected enrollment and witness files; its JSON explicitly labels all returned evidence as historical. It never issues a network request or tracker command, launches a process, chooses a unit, reads a credential, or converts a process exit into an accepted effect.

`openSupervisedEvidence(admissionId,checkerId)` supplies `readHistoricalLaunch`, `readWitness(binding)` and `readEffectReceipt(binding)`. The terminal/effect readers require the exact admission, queue, claim, task, project, revision, request profile and manager boot/invocation/cgroup. They revalidate enrollment custody around each read. A changed enrollment or mismatching identity rejects the frame. The root-owned `cancelled` marker returns an unsafe witness and withholds effect evidence, even when historical terminal files remain.

The operator supplies `operator/` as a root-owned real directory mode 0755 and, only after an independent domain verification, `effect.json` as a root-owned, single-link regular file mode 0444. There is no effect generator in this component. The exact record keys match the existing reconciliation-controller effect schema: `schema,binding,checkerId,checks,delivery,fence,kind,recordedAt,reportId`. An accepted record needs passed checks, verified or explicitly not-required delivery and a positive corroborated report ID. A releasable record needs `confirmed-no-effect`; a missing file is pending, never proof that no effect occurred. The existing controller additionally checks registration/deadline and server fence, and owns the terminal intent/outbox.

These readers are the production custody boundary for file evidence, not the complete controller service. Do not pass `readHistoricalLaunch` to `registerTaskServiceAdmission`: that method still requires two fresh protected live observations around remote inspection. Host installation and custody acceptance of the live bridge, exclusive supervisor dispatch, separate evidence signing, Pack HTTP composition and installed-version acceptance remain required before activation.

Every operation reloads the root enrollment before and after observing or reading evidence and compares it to its original deeply frozen scope. A changed scope, manager identity or actor custody rejects the observation. JSON decoding is fatal UTF-8; setuid/setgid/sticky mode bits also reject frames.

## Current live observation bridge

`supervised-live-witness.mjs serve <admissionId>` runs only as the enrolled witness UID. It owns the fixed Unix socket `witness/live.sock`, mode 0660, witnessUid:witnessReadGid, under the checked 0750 directory. Existing sockets, including stale ones, are held for explicit root recovery. There is no automatic service activation. Controller group access and runner exclusion require the same host custody acceptance as witness files.

`supervised-live-witness.mjs read <admissionId>` runs as controller UID and requests a new observation using the exact `ocw-live-witness/v1` protocol, operation `live-launch` and a fresh UUID nonce. Each accepted request invokes the process witness's full current stable systemd/cgroup observation. The bridge cannot launch or stop a process or certify an effect. Requests are bounded to 512 bytes, responses to 16 KiB, and transport to fifteen seconds (covering both bounded systemctl observations). Errors are generic. The reader revalidates root enrollment and socket custody before/after I/O and matches the response nonce.

`createSupervisedLiveReader(admissionId)` returns the async `readTrustedLaunch` function consumed by the existing `registerTaskServiceAdmission` adapter. Each call performs a new request; it never substitutes a historical launch file. Admission still requires two matching live observations around remote inspection. Socket IPC does not establish independent effect authority or complete the supervisor deployment.

Duplicate nonces within one service lifetime are rejected; the bounded 4096-entry nonce budget holds further requests for explicit service recovery instead of evicting identities. Restart still requires explicit recovery of any stale socket. This transport replay guard does not authorize or repeat process dispatch.

Socket publication binds a random staging socket in the same witness directory, sets its custody, hard-links it to the fixed name without replacement and removes the staging name. The final inode has one link. Libuv knows only the removed staging path; normal close cannot implicitly unlink a replacement at the fixed name. Explicit cleanup checks the published inode. Unsupported socket hard-link publication fails closed, with no rename fallback. Reader and server enforce single-link socket custody.

Each connection has an absolute fifteen-second deadline as well as an idle timeout; the service limits connections and listen backlog to four. Root cancellation is checked before and after the current process observation. Malformed requests, unknown operations, oversized bodies and repeated nonces receive a bounded generic hold response and close. A cancellation never receives a positive live launch response.

## Проверка локального обзора

Команды supervised-review.mjs принимают действие и ID допуска. Каталог operator
и файлы в нём создаёт доверенный установщик с правами 0755 и 0444 соответственно.
Каждый файл одноразовый. Не перенаправляйте вывод прямо в конечный файл.
Перед публикацией проверьте exit code и JSON, используйте writeOnce.
Корневой процесс не должен запускать код из каталога исполнителя.

1. После подтверждённого освобождения cgroup команда collect под root сверяет
   входы, review.md и отдельную копию. Два чтения Root окружают проверку.
   Сохраните локальный результат, изучите содержание и сверяйте журнал
   physical вызовов отдельно. В отчёт трекера запишите только полученную
   строку report и сохраните её номер. Маркер ordinary-review.json обозначает
   хеш объекта sourceCommit и changes с метаданными проверенного файла.
2. Только после независимой приёмки создайте decision.json с scopeHash,
   reportId, approvedDigest, deliveryVerified и noIrreversibleEffect.
   Два последних поля должны быть подтверждены. Команда approve под UID
   оператора выдаёт approval.json, check под UID эффекта выдаёт check.json.
   Роли получают разные pair-key через LoadCredential. В пределах 10 секунд
   оператор передаёт check.json в закрытый reconciliation-check. При потере
   ответа удерживайте результат до сверки, повторно не утверждайте.
3. После подтверждения от сервера сохраните scopeHash, reportId и актуальный
   fence как fence.json. Команда effect под root сверяет результат повторно.
   Контроллер независимо сверяет terminal и публикует activation/completion.json.
   Команда witness под UID эффекта формирует witness.json со сроком 45 секунд.
   Не подменяйте UUID запроса идентификатором systemd.
4. Для доказанного отсутствия эффекта вместо collect используется
   collect-failure или collect-stop. Требуется отдельное ручное подтверждение
   safeRemainder в decision.json. Нельзя считать отсутствие отчёта таким
   подтверждением. После fence.json для сбоя нужен effect, для остановки
   дождитесь activation/stop-completion.json от контроллера. Затем approve
   подписывает остаток, witness формирует witness.json либо stop.json.
   При неопределённом исходе не выдавайте решение. После записи квитанции
   освобождение требует отдельного разрешения Root.

При отмене до completion храните отдельные stop-artifact.json, stop-decision.json,
stop-fence.json и stop-approval.json в operator/. Не заменяйте предыдущие файлы.
Если completion уже существует, дождитесь идентичного stop-completion и
завершите подпись исходного witness.json с прежним решением, отчётом и fence.
Повторная приёмка успешного эффекта запрещена.

Если до completion уже есть check.json, выдача остатка блокируется.
Зафиксируйте check.json до отправки. Сверьте принятие по канонической
квитанции ordinary_check_receipt при утрате ответа. Только после подтверждения
запишите исходный fence.json, завершите проверку effect и подпишите witness.json
по stop-completion. При неизвестном результате сохраните удержание без нового POST.
