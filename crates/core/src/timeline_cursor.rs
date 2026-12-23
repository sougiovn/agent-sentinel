//! Deterministic per-item cursors for timeline pagination, shared by the SQLite store and the
//! daemon's live sessions. The TypeScript client implements the same encoding, so the format is
//! part of the HTTP contract:
//!
//! - `user:{id}` / `agent:{id}` / `thought:{id}`
//! - `tool:{tool_call_id}` / `perm:{request_id}` / `ask:{request_id}`
//! - `done:{ts_ms}:{stop_reason}`
//! - `err:{ts_ms}:{fnv1a64(message):016x}`

use leash_protocol::TimelineItem;

/// Returned to callers when a `before`/`after`/`around` cursor is not present in the timeline.
pub const UNKNOWN_TIMELINE_CURSOR: &str = "unknown timeline cursor";

/// FNV-1a 64-bit hash over `bytes`.
pub fn fnv1a64(bytes: &[u8]) -> u64 {
    let mut hash: u64 = 0xcbf2_9ce4_8422_2325;
    for &byte in bytes {
        hash ^= u64::from(byte);
        hash = hash.wrapping_mul(0x0000_0100_0000_01b3);
    }
    hash
}

/// The stable cursor for one timeline item.
pub fn timeline_item_cursor(item: &TimelineItem) -> String {
    match item {
        TimelineItem::UserMessage { id, .. } => format!("user:{id}"),
        TimelineItem::AgentMessage { id, .. } => format!("agent:{id}"),
        TimelineItem::AgentThought { id, .. } => format!("thought:{id}"),
        TimelineItem::ToolCall { tool_call_id, .. } => format!("tool:{tool_call_id}"),
        TimelineItem::PermissionRequest { request_id, .. } => format!("perm:{request_id}"),
        TimelineItem::ElicitationRequest { request_id, .. } => format!("ask:{request_id}"),
        TimelineItem::TurnFinished { stop_reason, ts_ms } => format!("done:{ts_ms}:{stop_reason}"),
        TimelineItem::Error { message, ts_ms } => {
            format!("err:{ts_ms}:{:016x}", fnv1a64(message.as_bytes()))
        }
    }
}

/// Which slice of a session's timeline to load.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum TimelinePageQuery {
    /// The newest `limit` items.
    Latest { limit: usize },
    /// Up to `limit` items older than `cursor`, ending just before it.
    Before { cursor: String, limit: usize },
    /// Up to `limit` items newer than `cursor`, starting just after it.
    After { cursor: String, limit: usize },
    /// Up to `limit` items centered on `cursor`, anchored on the cursor item.
    Around { cursor: String, limit: usize },
}

impl TimelinePageQuery {
    pub fn limit(&self) -> usize {
        match self {
            Self::Latest { limit }
            | Self::Before { limit, .. }
            | Self::After { limit, .. }
            | Self::Around { limit, .. } => *limit,
        }
    }

    pub fn cursor(&self) -> Option<&str> {
        match self {
            Self::Latest { .. } => None,
            Self::Before { cursor, .. }
            | Self::After { cursor, .. }
            | Self::Around { cursor, .. } => Some(cursor),
        }
    }
}

/// A chronological (`old -> new`) slice of a timeline plus the cursors that reach its neighbors.
#[derive(Debug, Clone)]
pub struct TimelinePage {
    pub items: Vec<TimelineItem>,
    pub older_offset: Option<String>,
    pub newer_offset: Option<String>,
}

impl TimelinePage {
    pub fn empty() -> Self {
        Self {
            items: Vec::new(),
            older_offset: None,
            newer_offset: None,
        }
    }
}

/// Slice an in-memory timeline with the same semantics as the SQLite page queries. Returns `None`
/// when the cursor is not present in the timeline. `limit == 0` yields an empty page.
pub fn slice_timeline(
    timeline: &[TimelineItem],
    query: &TimelinePageQuery,
) -> Option<TimelinePage> {
    let limit = query.limit();
    if limit == 0 {
        // Still validate the cursor so an unknown cursor is reported even for an empty page.
        if let Some(cursor) = query.cursor()
            && !timeline
                .iter()
                .any(|item| timeline_item_cursor(item) == cursor)
        {
            return None;
        }
        return Some(TimelinePage::empty());
    }

    match query {
        TimelinePageQuery::Latest { limit } => {
            if timeline.is_empty() {
                return Some(TimelinePage::empty());
            }
            let start = timeline.len().saturating_sub(*limit);
            let items = timeline[start..].to_vec();
            let older_offset = if start > 0 {
                items.first().map(timeline_item_cursor)
            } else {
                None
            };
            Some(TimelinePage {
                items,
                older_offset,
                newer_offset: None,
            })
        }
        TimelinePageQuery::Before { cursor, limit } => {
            // Latest match, mirroring the SQLite anchor: repeated cursors never skip an item.
            let anchor = timeline
                .iter()
                .rposition(|item| timeline_item_cursor(item) == *cursor)?;
            if anchor == 0 {
                return Some(TimelinePage::empty());
            }
            let start = anchor.saturating_sub(*limit);
            let items = timeline[start..anchor].to_vec();
            let older_offset = if start > 0 {
                items.first().map(timeline_item_cursor)
            } else {
                None
            };
            let newer_offset = items.last().map(timeline_item_cursor);
            Some(TimelinePage {
                items,
                older_offset,
                newer_offset,
            })
        }
        TimelinePageQuery::After { cursor, limit } => {
            // Earliest match, mirroring the SQLite anchor.
            let anchor = timeline
                .iter()
                .position(|item| timeline_item_cursor(item) == *cursor)?;
            let start = anchor + 1;
            if start >= timeline.len() {
                return Some(TimelinePage::empty());
            }
            let end = (start + *limit).min(timeline.len());
            let items = timeline[start..end].to_vec();
            let older_offset = items.first().map(timeline_item_cursor);
            let newer_offset = if end < timeline.len() {
                items.last().map(timeline_item_cursor)
            } else {
                None
            };
            Some(TimelinePage {
                items,
                older_offset,
                newer_offset,
            })
        }
        TimelinePageQuery::Around { cursor, limit } => {
            // Latest match, mirroring the SQLite anchor.
            let anchor = timeline
                .iter()
                .rposition(|item| timeline_item_cursor(item) == *cursor)?;
            let before_n = limit.saturating_sub(1) / 2;
            let after_n = limit - 1 - before_n;
            let start = anchor.saturating_sub(before_n);
            let end = (anchor + 1 + after_n).min(timeline.len());
            let items = timeline[start..end].to_vec();
            let older_offset = if start > 0 {
                items.first().map(timeline_item_cursor)
            } else {
                None
            };
            let newer_offset = if end < timeline.len() {
                items.last().map(timeline_item_cursor)
            } else {
                None
            };
            Some(TimelinePage {
                items,
                older_offset,
                newer_offset,
            })
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use leash_protocol::{ElicitationAction, PermissionOptionDto};

    fn item_at(index: usize) -> TimelineItem {
        TimelineItem::AgentMessage {
            id: format!("m{index}"),
            text: format!("message {index}"),
            ts_ms: index as i64,
        }
    }

    fn timeline(len: usize) -> Vec<TimelineItem> {
        (0..len).map(item_at).collect()
    }

    fn ids(page: &TimelinePage) -> Vec<&str> {
        page.items
            .iter()
            .map(|item| match item {
                TimelineItem::AgentMessage { id, .. } => id.as_str(),
                _ => panic!("expected agent message"),
            })
            .collect()
    }

    #[test]
    fn fnv1a64_matches_known_vectors() {
        assert_eq!(fnv1a64(b""), 0xcbf2_9ce4_8422_2325);
        assert_eq!(fnv1a64(b"a"), 0xaf63_dc4c_8601_ec8c);
        assert_eq!(fnv1a64(b"foobar"), 0x8594_4171_f739_67e8);
    }

    #[test]
    fn cursors_follow_the_protocol_contract() {
        assert_eq!(
            timeline_item_cursor(&TimelineItem::UserMessage {
                id: "u1".into(),
                text: "hi".into(),
                images: Vec::new(),
                files: Vec::new(),
                source: Default::default(),
                ts_ms: 1,
            }),
            "user:u1"
        );
        assert_eq!(
            timeline_item_cursor(&TimelineItem::AgentMessage {
                id: "a1".into(),
                text: "hi".into(),
                ts_ms: 2,
            }),
            "agent:a1"
        );
        assert_eq!(
            timeline_item_cursor(&TimelineItem::AgentThought {
                id: "t1".into(),
                text: "hmm".into(),
                ts_ms: 3,
            }),
            "thought:t1"
        );
        assert_eq!(
            timeline_item_cursor(&TimelineItem::ToolCall {
                tool_call_id: "tc1".into(),
                title: "tool".into(),
                kind: "other".into(),
                status: "completed".into(),
                raw_input: None,
                raw_output: None,
                images: Vec::new(),
                ts_ms: 4,
            }),
            "tool:tc1"
        );
        assert_eq!(
            timeline_item_cursor(&TimelineItem::PermissionRequest {
                request_id: "p1".into(),
                tool_call_id: "tc1".into(),
                title: "allow".into(),
                options: Vec::<PermissionOptionDto>::new(),
                resolved_option_id: None,
                cancelled: false,
                ts_ms: 5,
            }),
            "perm:p1"
        );
        assert_eq!(
            timeline_item_cursor(&TimelineItem::ElicitationRequest {
                request_id: "q1".into(),
                tool_call_id: None,
                message: "pick".into(),
                requested_schema: serde_json::json!({}),
                resolved_action: Some(ElicitationAction::Accept),
                resolved_content: None,
                ts_ms: 6,
            }),
            "ask:q1"
        );
        assert_eq!(
            timeline_item_cursor(&TimelineItem::TurnFinished {
                stop_reason: "end_turn".into(),
                ts_ms: 7,
            }),
            "done:7:end_turn"
        );
        assert_eq!(
            timeline_item_cursor(&TimelineItem::Error {
                message: "foobar".into(),
                ts_ms: 8,
            }),
            "err:8:85944171f73967e8"
        );
    }

    #[test]
    fn slices_latest_before_after_and_around() {
        let all = timeline(10);

        let latest = slice_timeline(&all, &TimelinePageQuery::Latest { limit: 3 }).unwrap();
        assert_eq!(ids(&latest), vec!["m7", "m8", "m9"]);
        assert_eq!(latest.older_offset.as_deref(), Some("agent:m7"));
        assert_eq!(latest.newer_offset, None);

        let latest_all = slice_timeline(&all, &TimelinePageQuery::Latest { limit: 20 }).unwrap();
        assert_eq!(ids(&latest_all).len(), 10);
        assert_eq!(latest_all.older_offset, None);
        assert_eq!(latest_all.newer_offset, None);

        let before = slice_timeline(
            &all,
            &TimelinePageQuery::Before {
                cursor: "agent:m5".into(),
                limit: 3,
            },
        )
        .unwrap();
        assert_eq!(ids(&before), vec!["m2", "m3", "m4"]);
        assert_eq!(before.older_offset.as_deref(), Some("agent:m2"));
        assert_eq!(before.newer_offset.as_deref(), Some("agent:m4"));

        let before_edge = slice_timeline(
            &all,
            &TimelinePageQuery::Before {
                cursor: "agent:m1".into(),
                limit: 3,
            },
        )
        .unwrap();
        assert_eq!(ids(&before_edge), vec!["m0"]);
        assert_eq!(before_edge.older_offset, None);
        assert_eq!(before_edge.newer_offset.as_deref(), Some("agent:m0"));

        let after = slice_timeline(
            &all,
            &TimelinePageQuery::After {
                cursor: "agent:m5".into(),
                limit: 3,
            },
        )
        .unwrap();
        assert_eq!(ids(&after), vec!["m6", "m7", "m8"]);
        assert_eq!(after.older_offset.as_deref(), Some("agent:m6"));
        assert_eq!(after.newer_offset.as_deref(), Some("agent:m8"));

        let after_tail = slice_timeline(
            &all,
            &TimelinePageQuery::After {
                cursor: "agent:m8".into(),
                limit: 3,
            },
        )
        .unwrap();
        assert_eq!(ids(&after_tail), vec!["m9"]);
        assert_eq!(after_tail.older_offset.as_deref(), Some("agent:m9"));
        assert_eq!(after_tail.newer_offset, None);

        let around = slice_timeline(
            &all,
            &TimelinePageQuery::Around {
                cursor: "agent:m5".into(),
                limit: 5,
            },
        )
        .unwrap();
        assert_eq!(ids(&around), vec!["m3", "m4", "m5", "m6", "m7"]);
        assert_eq!(around.older_offset.as_deref(), Some("agent:m3"));
        assert_eq!(around.newer_offset.as_deref(), Some("agent:m7"));

        let around_one = slice_timeline(
            &all,
            &TimelinePageQuery::Around {
                cursor: "agent:m5".into(),
                limit: 1,
            },
        )
        .unwrap();
        assert_eq!(ids(&around_one), vec!["m5"]);
        assert_eq!(around_one.older_offset.as_deref(), Some("agent:m5"));
        assert_eq!(around_one.newer_offset.as_deref(), Some("agent:m5"));

        let empty = slice_timeline(&all, &TimelinePageQuery::Latest { limit: 0 }).unwrap();
        assert!(empty.items.is_empty());
        assert_eq!(empty.older_offset, None);
        assert_eq!(empty.newer_offset, None);

        assert!(
            slice_timeline(
                &all,
                &TimelinePageQuery::Before {
                    cursor: "agent:nope".into(),
                    limit: 3,
                }
            )
            .is_none()
        );
        assert!(slice_timeline(&all, &TimelinePageQuery::Latest { limit: 0 }).is_some());
    }
}
