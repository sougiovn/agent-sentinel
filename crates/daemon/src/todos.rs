//! Agent-owned task lists.
//!
//! ACP gives every agent the same tool-call stream, but each agent names and shapes its todo tool
//! differently. The [`TodoParser`] implementations below own those differences; [`TodoState`]
//! keeps one normalized list per session, and the daemon sends snapshots to the UI.

use leash_protocol::{AgentKind, SessionTodo, SessionTodos, TimelineItem, TodoStatus};
use serde_json::Value;

/// One tool call as seen by a parser.
pub struct TodoTool<'a> {
    pub title: &'a str,
    pub raw_input: Option<&'a Value>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
enum ParsedTodo {
    List(Vec<SessionTodo>),
    Focus(String),
}

/// The agent-specific part: recognize its todo tool calls and normalize their statuses.
trait TodoParser: Send + Sync {
    fn parse(&self, tool: &TodoTool<'_>) -> Option<ParsedTodo>;
}

struct OpenCodeTodoParser;

impl TodoParser for OpenCodeTodoParser {
    fn parse(&self, tool: &TodoTool<'_>) -> Option<ParsedTodo> {
        if !tool.title.eq_ignore_ascii_case("todowrite") {
            return None;
        }
        let todos = tool.raw_input?.get("todos")?.as_array()?;
        Some(ParsedTodo::List(
            todos
                .iter()
                .filter_map(|todo| {
                    let title = todo
                        .get("content")
                        .or_else(|| todo.get("title"))
                        .and_then(Value::as_str)?
                        .trim();
                    if title.is_empty() {
                        return None;
                    }
                    let status = match todo.get("status").and_then(Value::as_str)? {
                        "completed" => TodoStatus::Completed,
                        "in_progress" => TodoStatus::InProgress,
                        "cancelled" => TodoStatus::Cancelled,
                        _ => TodoStatus::Pending,
                    };
                    Some(SessionTodo {
                        title: title.to_string(),
                        status,
                    })
                })
                .collect(),
        ))
    }
}

struct AgyTodoParser;

impl TodoParser for AgyTodoParser {
    fn parse(&self, tool: &TodoTool<'_>) -> Option<ParsedTodo> {
        let title = tool.title.to_ascii_lowercase();
        let steps_title = title.contains("update_steps") || title.contains("update steps");
        if steps_title && let Some(steps) = tool.raw_input?.get("steps").and_then(Value::as_array) {
            let items = steps
                .iter()
                .filter_map(|step| {
                    let title = step.get("title").and_then(Value::as_str)?.trim();
                    if title.is_empty() {
                        return None;
                    }
                    let status = match step.get("status").and_then(Value::as_str)? {
                        "done" | "completed" => TodoStatus::Completed,
                        "in_progress" => TodoStatus::InProgress,
                        "skipped" => TodoStatus::Skipped,
                        "failed" => TodoStatus::Failed,
                        "cancelled" => TodoStatus::Cancelled,
                        _ => TodoStatus::Pending,
                    };
                    Some(SessionTodo {
                        title: title.to_string(),
                        status,
                    })
                })
                .collect();
            return Some(ParsedTodo::List(items));
        }
        let focus_title = title.contains("update_focus") || title.contains("update focus");
        if focus_title && let Some(focus) = tool.raw_input?.get("focus").and_then(Value::as_str) {
            return Some(ParsedTodo::Focus(focus.trim().to_string()));
        }
        None
    }
}

struct NoTodoParser;

impl TodoParser for NoTodoParser {
    fn parse(&self, _tool: &TodoTool<'_>) -> Option<ParsedTodo> {
        None
    }
}

static OPENCODE: OpenCodeTodoParser = OpenCodeTodoParser;
static AGY: AgyTodoParser = AgyTodoParser;
static NONE: NoTodoParser = NoTodoParser;

fn parser_for(agent: AgentKind) -> &'static dyn TodoParser {
    match agent {
        AgentKind::Opencode => &OPENCODE,
        AgentKind::Agy => &AGY,
        // Claude Code and Codex do not have a verified todo tool here yet. Adding one is only a
        // new TodoParser and a match arm, not a change to the session state or the UI.
        AgentKind::Claude | AgentKind::Codex => &NONE,
    }
}

/// What changed after one tool call, so the caller can emit an event and a notification once.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub struct TodoChange {
    pub changed: bool,
    /// The list went from empty to non-empty, so this turn created it.
    pub created: bool,
    pub newly_finished: bool,
}

/// The normalized task list for one session, kept in memory and rebuilt from the timeline on load.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct TodoState {
    items: Vec<SessionTodo>,
    focus: Option<String>,
    completed_at_ms: Option<i64>,
}

impl TodoState {
    /// The snapshot the API and event stream carry. `None` when the agent has no list.
    pub fn snapshot(&self) -> Option<SessionTodos> {
        if self.items.is_empty() {
            return None;
        }
        let total = self.items.len();
        let completed = self
            .items
            .iter()
            .filter(|item| item.status == TodoStatus::Completed)
            .count();
        let finished = !self
            .items
            .iter()
            .any(|item| matches!(item.status, TodoStatus::Pending | TodoStatus::InProgress));
        let current = if finished {
            None
        } else {
            self.focus
                .clone()
                .filter(|focus| !focus.is_empty())
                .or_else(|| {
                    self.items
                        .iter()
                        .find(|item| item.status == TodoStatus::InProgress)
                        .map(|item| item.title.clone())
                })
        };
        Some(SessionTodos {
            items: self.items.clone(),
            total,
            completed,
            current,
            finished,
            completed_at_ms: if finished { self.completed_at_ms } else { None },
        })
    }

    fn apply(&mut self, parsed: ParsedTodo, now_ms: i64) -> TodoChange {
        let before = self.snapshot();
        match parsed {
            ParsedTodo::List(items) => {
                if items.is_empty() {
                    self.items.clear();
                    self.focus = None;
                    self.completed_at_ms = None;
                } else if items != self.items {
                    self.items = items;
                    let finished = !self.items.iter().any(|item| {
                        matches!(item.status, TodoStatus::Pending | TodoStatus::InProgress)
                    });
                    self.completed_at_ms = finished.then_some(now_ms);
                }
            }
            ParsedTodo::Focus(focus) => {
                let focus = focus.trim();
                if focus.is_empty() {
                    self.focus = None;
                } else {
                    self.focus = Some(focus.to_string());
                }
            }
        }

        let after = self.snapshot();
        let was_finished = before.as_ref().is_some_and(|todos| todos.finished);
        let is_finished = after.as_ref().is_some_and(|todos| todos.finished);
        TodoChange {
            changed: before != after,
            created: before.is_none() && after.is_some(),
            newly_finished: is_finished && !was_finished,
        }
    }
}

/// Offer one tool call to the session agent's parser and update its normalized list.
pub fn observe_tool(
    state: &mut TodoState,
    agent: AgentKind,
    title: &str,
    raw_input: Option<&Value>,
    now_ms: i64,
) -> TodoChange {
    let Some(parsed) = parser_for(agent).parse(&TodoTool { title, raw_input }) else {
        return TodoChange::default();
    };
    state.apply(parsed, now_ms)
}

/// Offer a timeline tool call to the session agent's parser.
pub fn observe_item(
    state: &mut TodoState,
    agent: AgentKind,
    item: &TimelineItem,
    now_ms: i64,
) -> TodoChange {
    let TimelineItem::ToolCall {
        title, raw_input, ..
    } = item
    else {
        return TodoChange::default();
    };
    observe_tool(state, agent, title, raw_input.as_ref(), now_ms)
}

/// Rebuild a session's list from its persisted timeline (worker start or a stopped session).
pub fn rebuild(agent: AgentKind, timeline: &[TimelineItem]) -> TodoState {
    let parser = parser_for(agent);
    let mut state = TodoState::default();
    for item in timeline {
        let TimelineItem::ToolCall {
            title,
            raw_input,
            ts_ms,
            ..
        } = item
        else {
            continue;
        };
        if let Some(parsed) = parser.parse(&TodoTool {
            title,
            raw_input: raw_input.as_ref(),
        }) {
            state.apply(parsed, *ts_ms);
        }
    }
    state
}

#[cfg(test)]
mod tests {
    use super::*;
    use leash_protocol::TimelineItem;

    fn opencode_input() -> Value {
        serde_json::json!({
            "todos": [
                { "content": "Inspect the code", "status": "in_progress" },
                { "content": "Make the change", "status": "pending" },
                { "content": "Run the tests", "status": "pending" }
            ]
        })
    }

    fn agy_input() -> Value {
        serde_json::json!({
            "steps": [
                { "title": "Inspect the code", "status": "in_progress" },
                { "title": "Make the change", "status": "pending" },
                { "title": "Run the tests", "status": "pending" }
            ]
        })
    }

    fn tool_call(title: &str, raw_input: Value, ts_ms: i64) -> TimelineItem {
        TimelineItem::ToolCall {
            tool_call_id: "tc1".into(),
            title: title.into(),
            kind: "other".into(),
            status: "completed".into(),
            raw_input: Some(raw_input),
            raw_output: None,
            images: Vec::new(),
            ts_ms,
        }
    }

    #[test]
    fn parses_opencode_todowrite() {
        let mut state = TodoState::default();
        let change = observe_tool(
            &mut state,
            AgentKind::Opencode,
            "todowrite",
            Some(&opencode_input()),
            10,
        );
        assert!(change.changed);
        assert!(!change.newly_finished);
        let todos = state.snapshot().unwrap();
        assert_eq!(todos.total, 3);
        assert_eq!(todos.completed, 0);
        assert_eq!(todos.current.as_deref(), Some("Inspect the code"));
        assert!(!todos.finished);
    }

    #[test]
    fn reports_when_the_agent_creates_a_new_list() {
        let mut state = TodoState::default();
        let first = observe_tool(
            &mut state,
            AgentKind::Opencode,
            "todowrite",
            Some(&opencode_input()),
            10,
        );
        assert!(first.created);
        assert!(first.changed);

        let update = observe_tool(
            &mut state,
            AgentKind::Opencode,
            "todowrite",
            Some(&serde_json::json!({
                "todos": [
                    { "content": "Inspect the code", "status": "completed" },
                    { "content": "Make the change", "status": "in_progress" }
                ]
            })),
            20,
        );
        assert!(!update.created);

        observe_tool(
            &mut state,
            AgentKind::Opencode,
            "todowrite",
            Some(&serde_json::json!({ "todos": [] })),
            30,
        );
        let recreated = observe_tool(
            &mut state,
            AgentKind::Opencode,
            "todowrite",
            Some(&opencode_input()),
            40,
        );
        assert!(recreated.created);
    }

    #[test]
    fn parses_agy_update_steps_and_normalizes_done() {
        let mut state = TodoState::default();
        let mut input = agy_input();
        input["steps"][0]["status"] = serde_json::json!("done");
        input["steps"][1]["status"] = serde_json::json!("failed");
        input["steps"][2]["status"] = serde_json::json!("in_progress");
        observe_tool(
            &mut state,
            AgentKind::Agy,
            "Run update_steps",
            Some(&input),
            20,
        );
        let todos = state.snapshot().unwrap();
        assert_eq!(todos.completed, 1);
        assert_eq!(todos.items[0].status, TodoStatus::Completed);
        assert_eq!(todos.items[1].status, TodoStatus::Failed);
        assert!(!todos.finished);
        assert_eq!(todos.current.as_deref(), Some("Run the tests"));
    }

    #[test]
    fn includes_agy_update_focus_in_the_current_line() {
        let mut state = TodoState::default();
        observe_tool(
            &mut state,
            AgentKind::Agy,
            "Run update_steps",
            Some(&agy_input()),
            20,
        );
        let change = observe_tool(
            &mut state,
            AgentKind::Agy,
            "Run update_focus",
            Some(&serde_json::json!({ "focus": "Reading the auth middleware" })),
            21,
        );
        assert!(change.changed);
        assert_eq!(
            state.snapshot().unwrap().current.as_deref(),
            Some("Reading the auth middleware")
        );
    }

    #[test]
    fn keeps_a_focus_that_arrives_before_the_list() {
        let mut state = TodoState::default();
        observe_tool(
            &mut state,
            AgentKind::Agy,
            "Run update_focus",
            Some(&serde_json::json!({ "focus": "Reading the auth middleware" })),
            5,
        );
        assert!(state.snapshot().is_none());
        observe_tool(
            &mut state,
            AgentKind::Agy,
            "Run update_steps",
            Some(&agy_input()),
            6,
        );
        assert_eq!(
            state.snapshot().unwrap().current.as_deref(),
            Some("Reading the auth middleware")
        );
    }

    #[test]
    fn reports_the_finished_transition_once_and_sets_the_timestamp() {
        let mut state = TodoState::default();
        observe_tool(
            &mut state,
            AgentKind::Opencode,
            "todowrite",
            Some(&opencode_input()),
            10,
        );
        let input = serde_json::json!({
            "todos": [
                { "content": "Inspect the code", "status": "completed" },
                { "content": "Make the change", "status": "completed" },
                { "content": "Run the tests", "status": "completed" }
            ]
        });
        let finished = observe_tool(
            &mut state,
            AgentKind::Opencode,
            "todowrite",
            Some(&input),
            30,
        );
        assert!(finished.changed);
        assert!(finished.newly_finished);
        assert_eq!(state.snapshot().unwrap().completed_at_ms, Some(30));
        let duplicate = observe_tool(
            &mut state,
            AgentKind::Opencode,
            "todowrite",
            Some(&input),
            40,
        );
        assert!(!duplicate.changed);
        assert!(!duplicate.newly_finished);
    }

    #[test]
    fn clearing_the_list_removes_the_snapshot() {
        let mut state = TodoState::default();
        observe_tool(
            &mut state,
            AgentKind::Opencode,
            "todowrite",
            Some(&opencode_input()),
            10,
        );
        let change = observe_tool(
            &mut state,
            AgentKind::Opencode,
            "todowrite",
            Some(&serde_json::json!({ "todos": [] })),
            20,
        );
        assert!(change.changed);
        assert!(state.snapshot().is_none());
    }

    #[test]
    fn rebuilds_from_the_latest_timeline_call() {
        let timeline = vec![
            tool_call("todowrite", opencode_input(), 10),
            tool_call(
                "todowrite",
                serde_json::json!({
                    "todos": [
                        { "content": "Inspect the code", "status": "completed" },
                        { "content": "Make the change", "status": "in_progress" },
                        { "content": "Run the tests", "status": "pending" }
                    ]
                }),
                30,
            ),
        ];
        let todos = rebuild(AgentKind::Opencode, &timeline).snapshot().unwrap();
        assert_eq!(todos.completed, 1);
        assert_eq!(todos.current.as_deref(), Some("Make the change"));
        assert!(!todos.finished);
    }

    #[test]
    fn ignores_other_agents_and_other_tools() {
        let mut state = TodoState::default();
        let change = observe_tool(
            &mut state,
            AgentKind::Claude,
            "todowrite",
            Some(&opencode_input()),
            10,
        );
        assert!(!change.changed);
        let change = observe_tool(
            &mut state,
            AgentKind::Agy,
            "Run something_else",
            Some(&serde_json::json!({ "steps": [] })),
            10,
        );
        assert!(!change.changed);
        assert!(state.snapshot().is_none());
    }
}
