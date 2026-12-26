package worker

import (
	"cmp"
	"context"
	"slices"
	"time"

	st "forge.local/contracts/storage/v1"
	"forge.local/worker/internal/runner"
)

// The runner emits at most one observation per stage. The supervisor owns
// the checkpoint, including the immutable copy used for session projections.
type observation struct {
	stage runner.Stage
	at    time.Time
}
type contractorProgress struct {
	Stages        [runner.StageCount]time.Time
	InterruptedAt time.Time
	Stop          string
}

func (job *process) observe(stage runner.Stage) {
	if stage >= runner.StageCount {
		return
	}
	select {
	case job.progress <- observation{stage, time.Now().UTC()}:
	default:
	}
}

func (job *process) collect(p *contractorProgress) bool {
	changed := false
	for {
		select {
		case o := <-job.progress:
			if p.Stages[o.stage].IsZero() {
				p.Stages[o.stage] = o.at
				changed = true
			}
		default:
			return changed
		}
	}
}

func (a *attempt) noteInterruption() {
	if a.Git == nil || a.SessionID == "" || !a.Git.Progress.InterruptedAt.IsZero() {
		return
	}
	p := &a.Git.Progress
	p.InterruptedAt = time.Now().UTC()
	switch {
	case a.Git.Result.Reason == "lease_lost":
		p.Stop = "lease"
	case a.Git.Result.Reason == "base_changed":
		p.Stop = "base"
	case a.Stage == "running":
		p.Stop = "process"
	default:
		p.Stop = "unconfirmed"
	}
}

func (p contractorProgress) stopText() string {
	switch p.Stop {
	case "lease":
		return "Назначение не удалось продлить. Сверьте владельца и последствия запуска перед новой попыткой."
	case "base":
		return "Исходная ревизия не подтверждена. Сверьте рабочую ветку и профиль проекта."
	case "process":
		return "Связь с процессом потеряна. Проверьте группу процессов и рабочую копию через attempt inspect. Не повторяйте запуск до сверки."
	default:
		return "Продолжение попытки остановлено. Сверьте назначение, отчёт и квитанции до повторной доставки."
	}
}

var stages = [runner.StageCount]struct{ id, text string }{
	runner.Checkout: {"checkout", "Начата подготовка рабочей копии Git."},
	runner.Harness:  {"harness", "Рабочая копия готова. Начат этап исполнителя."},
	runner.Package:  {"package", "Исполнитель завершился успешно. Начата проверка изменений и сборка патча."},
	runner.Verify:   {"verify", "Патч применён в отдельной копии. Начат этап проверки."},
}

// Keep session history and supervisor observations distinct. Every projected
// line has one stable id, time and position across snapshots and reconnects.
func (p contractorProgress) merge(tail []st.Line) ([]st.Line, error) {
	if p == (contractorProgress{}) {
		return tail, nil
	}
	lines := slices.Clone(tail)
	add := func(id string, position uint64, at time.Time, text, phase string) error {
		for _, line := range lines {
			if line.Position == position || line.EventID == id {
				return ErrForbidden
			}
		}
		lines = append(lines, st.Line{Event: st.Event{EventID: id, At: at, Kind: "status", Text: text}, Position: position, Revision: 1, Phase: phase})
		return nil
	}
	for i, at := range p.Stages {
		if !at.IsZero() {
			stage := stages[i]
			if err := add(stage.id, uint64(i)+3, at, stage.text, "complete"); err != nil {
				return nil, err
			}
		}
	}
	if !p.InterruptedAt.IsZero() {
		if err := add("interrupted", 8, p.InterruptedAt, p.stopText(), "failed"); err != nil {
			return nil, err
		}
	}
	slices.SortFunc(lines, func(a, b st.Line) int { return cmp.Compare(a.Position, b.Position) })
	return lines, nil
}

func (a *attempt) resultText() string {
	if a.Cancel {
		return "Получена команда отмены. Сверьте рабочую копию и возможные внешние действия."
	}
	switch a.Git.Result.Reason {
	case "passed":
		if a.requiresDelivery() {
			return "Проверка пройдена. Подтверждение доставки смотрите в квитанциях отчёта."
		}
		return "Проверка пройдена. Итог попытки и пакет смотрите в отчёте."
	case "resource_limit":
		return "Не удалось применить лимиты попытки или исчерпан бюджет. Проверьте cgroup и место в рабочей копии."
	case "checkout_failed":
		return "Рабочую копию подготовить не удалось. Проверьте доступ к репозиторию и исходную ревизию."
	case "contractor_failed":
		return "Исполнитель завершился с ошибкой. Проверьте профиль и доступ к инструментам."
	case "unsafe_changes":
		return "Патч не принят. Проверьте наличие изменений, разрешённые пути и отсутствие секретов."
	case "package_failed":
		return "Не удалось записать патч. Проверьте свободное место и права на каталог попытки."
	case "apply_failed":
		return "Патч не применился в отдельной копии. Сверьте исходную ревизию и состав изменений."
	case "verification_failed":
		return "Проверка патча не пройдена. Проверьте команду проверки и результат в отдельной копии."
	case "timeout_or_stop":
		return "Время истекло или выполнение остановлено. Проверьте лимит времени и последствия запуска."
	case "operator_reconciled":
		return "Оператор подтвердил остановку и сверил последствия. Попытка закрыта с ошибкой, рабочая копия сохранена."
	default:
		return "Результат не подтверждён. Сверьте состояние попытки и отчёт перед новым запуском."
	}
}

func (a *attempt) contractorLine(complete bool) st.Line {
	c := a.Claim
	// Position 1 belongs to the single legacy "message" line.
	event := st.Event{WorkerID: c.WorkerID, ProjectID: c.ProjectID, AttemptID: c.AttemptID, EventID: "allocated", At: a.Started, Kind: "status", Text: "Для попытки выделено рабочее место."}
	position, phase := uint64(2), "complete"
	if complete {
		event.EventID, event.At, event.Text = "result", a.Ended, a.resultText()
		position = 7
		if a.Git.Result.Reason == "operator_reconciled" {
			position = 9
		}
		if a.Outcome.Status != "done" {
			phase = "failed"
		}
	}
	return st.Line{Event: event, SessionID: a.sessionID(), Agent: "contractor", Phase: phase, Position: position, Revision: 1}
}

func (a *attempt) recordContractor(ctx context.Context, w *Worker, complete bool) error {
	line := a.contractorLine(complete)
	// Analytics uses the start/end pair. Keep the original payload for
	// validated values, including retries of immutable pre-upgrade logs.
	event := line.Event
	event.EventID = "start"
	g := a.Git
	if complete {
		event.EventID = "end"
		switch g.Result.Reason {
		case "passed", "resource_limit", "checkout_failed", "contractor_failed", "unsafe_changes", "package_failed", "apply_failed", "verification_failed", "timeout_or_stop", "operator_reconciled":
			switch a.Outcome.Status {
			case "done", "cancelled", "failed":
				event.Text = "Contractor: " + a.Outcome.Status + " (" + g.Result.Reason + ")"
			}
		}
		if a.requiresDelivery() {
			event.Text = "Contractor: verification passed"
		}
	} else if gitOID.MatchString(g.Commit) && (g.Isolation == "trusted" || g.Isolation == "system") {
		event.Text = "Contractor: " + g.Commit + " (" + g.Isolation + ")"
	}
	if err := w.ports.Logs.Append(ctx, event); err != nil {
		return err
	}
	return w.ports.Sessions.Upsert(ctx, line)
}
