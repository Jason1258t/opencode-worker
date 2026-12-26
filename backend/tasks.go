package backend

import (
	"encoding/json"
	ts "forge.local/contracts/taskservice/v1"
	"slices"
)

func card(t ts.Task) object {
	if !slices.Contains([]string{"pending", "queued", "running", "blocked", "review", "done", "failed", "cancelled"}, t.Status) {
		t.Status = "unknown"
	}
	return object{"projectId": t.ProjectID, "taskId": t.TaskID, "revision": decimal(t.Revision), "generation": t.Generation, "status": t.Status,
		"fields": object{"title": t.Fields.Title, "description": t.Fields.Description, "criteria": append([]string{}, t.Fields.Criteria...), "dependsOn": append([]string{}, t.Fields.DependsOn...)}}
}

func (q *request) tasks() (any, error) {
	k := ts.Key{ProjectID: q.Project, TaskID: q.Task}
	w := ts.Write{ActorID: q.actor, IdempotencyKey: q.key}
	var t ts.Task
	var err error
	var f ts.Fields
	if q.body != nil {
		if err = json.Unmarshal(encode(q.body), &f); err != nil {
			return nil, invalid
		}
	}
	switch q.Operation {
	case "listProjects", "listTasks":
		return q.catalogPage()
	case "getTask":
		t, err = q.catalog.Get(q, k)
	case "createTask":
		t, err = q.editor.Create(q, w, q.Project, f)
	case "replaceTaskFields":
		t, err = q.editor.Replace(q, w, k, q.rev, f)
	case "deleteTask":
		return nil, q.editor.Delete(q, w, k, q.rev)
	case "enqueueTask":
		t, err = q.editor.Enqueue(q, w, k, q.rev)
	}
	if err != nil {
		return nil, err
	}
	if t.ProjectID != q.Project || q.Task != "" && t.TaskID != q.Task {
		return nil, ts.ErrUnavailable
	}
	return card(t), nil
}

func (q *request) catalogPage() (object, error) {
	authority, err := q.catalog.AuthorityID(q)
	if err != nil || authority == "" {
		return nil, ts.ErrUnavailable
	}
	scope := q.scope("page", authority, q.Operation, q.Project)
	if q.page.PageToken != "" {
		q.page.PageToken, err = q.resolve(scope, q.page.PageToken)
		if err != nil {
			return nil, err
		}
	}
	items := []object{}
	var next string
	out := object{"nextCursor": nil}
	if q.Operation == "listProjects" {
		p, err := q.catalog.Projects(q, q.page)
		if err != nil {
			return nil, err
		}
		next = p.NextPageToken
		for _, v := range p.Items {
			if q.allowed(Access{Operation: "listTasks", Project: v.ProjectID}) {
				items = append(items, object{"projectId": v.ProjectID, "name": v.Name})
			}
		}
	} else {
		p, err := q.catalog.List(q, q.Project, q.page)
		if err != nil {
			return nil, err
		}
		next = p.NextPageToken
		for _, v := range p.Items {
			if v.ProjectID != q.Project {
				return nil, ts.ErrUnavailable
			}
			if q.allowed(Access{Operation: "getTask", Project: q.Project, Task: v.TaskID}) {
				items = append(items, card(v))
			}
		}
		out["cursor"], err = q.cursor(q.scope("project", authority, q.Project), p.Cursor)
		if err != nil {
			return nil, err
		}
	}
	out["items"] = items
	if next != "" {
		out["nextCursor"], err = q.cursor(scope, next)
	}
	return out, err
}
