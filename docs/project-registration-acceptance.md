# #862 — приёмка точного маршрута проекта

Документ для оператора, не команда менять live. Дополняет план doc:142 и не заменяет штатные профили.

1. Зафиксировать точный task.project (slug, не выводить из текста/заголовка), канонический GitHub repo, branch main и SHA; для npm сверить утвердившийся version/SRI и CI на том же SHA.
2. В отдельном checkout повторить clone → worktree → npm ci → npm run check → npm pack --dry-run --ignore-scripts. Никаких deploy:site или npm publish для npm-library. Для site/worker и preparation действуют их собственные профильные проверки, не эти команды.
3. Под рабочим пользователем проверить отдельный клон, происхождение origin без вывода URL с credentials; сравнить local HEAD и git ls-remote origin refs/heads/main. Только при совпадении разрешён read-only receive-pack smoke: git push --dry-run --porcelain origin HEAD:refs/heads/main. Это не доказательство возможности реального пуша нового коммита при branch protection.
4. На временной базе провести exact route, unknown/missing project (blocked без fallback), повтор импорта без дублей, сохранение ID/generation/queuedAt; не мигрировать running и записи с историей. Отдельно проверить resume с двумя слотами на безопасной синтетической нагрузке.
5. До проверок не разрешать автономный запуск новых проектов. Согласовать отдельное окно регистрации, в нём проверить отсутствие active job и снять версионированный backup конфига и snapshot очереди. Не меняя live queue, установить только согласованные точные профили; после health read-back сверить repo/ref/profile, отсутствие fallback и неизменность active IDs. При несовпадении откатить только внесённую конфигурацию штатным способом, не сбрасывая историю очереди.
6. Evidence на каждый проект: slug, source SHA, published SRI (если применимо), CI, isolated route+checks, Git read/dry-run, host read-back. Отдельно обозначать published / configured / isolated-verified / live-accepted. Ни один пакет не закрывает #862 целиком.
