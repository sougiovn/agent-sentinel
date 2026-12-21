//! Server-side Markdown-to-HTML rendering for agent artifacts.
//!
//! Renders GitHub-flavored Markdown (tables, strikethrough, task lists, footnotes,
//! heading attributes) into a self-contained, mobile-first HTML5 document with
//! automatic light/dark theming. Raw HTML blocks and inline HTML inside Markdown
//! are escaped as text so a Markdown artifact never injects arbitrary markup or
//! scripts; the HTTP response also enforces a script-free sandbox CSP.

use pulldown_cmark::{Event, Options, Parser, html};

use super::escape_html;

/// Display metadata shown in the rendered Markdown header bar.
#[derive(Debug, Clone)]
pub struct MarkdownMeta<'a> {
    /// Human-readable document title.
    pub title: &'a str,
    /// Agent identifier (e.g. `antigravity`, `opencode`).
    pub agent: &'a str,
    /// Optional session title.
    pub session_title: Option<&'a str>,
    /// Optional session id.
    pub session_id: Option<&'a str>,
    /// Optional room title.
    pub room_title: Option<&'a str>,
    /// Optional room id.
    pub room_id: Option<&'a str>,
    /// RFC 3339 creation timestamp.
    pub created_at: &'a str,
}

fn context_badge(label: &str, title: Option<&str>, id: Option<&str>) -> String {
    match (title, id) {
        (Some(title), Some(id)) => format!(
            "<span class=\"meta-chip\" title=\"{id}\">{label}: {title}</span>",
            id = escape_html(id),
            label = escape_html(label),
            title = escape_html(title)
        ),
        (Some(title), None) => format!(
            "<span class=\"meta-chip\">{label}: {title}</span>",
            label = escape_html(label),
            title = escape_html(title)
        ),
        (None, Some(id)) => format!(
            "<span class=\"meta-chip meta-mono\" title=\"{label}\">{id}</span>",
            label = escape_html(label),
            id = escape_html(id)
        ),
        (None, None) => String::new(),
    }
}

/// Renders `markdown` into a complete, self-contained HTML5 document.
pub fn render_markdown_document(markdown: &str, meta: &MarkdownMeta<'_>) -> String {
    let mut options = Options::empty();
    options.insert(Options::ENABLE_TABLES);
    options.insert(Options::ENABLE_STRIKETHROUGH);
    options.insert(Options::ENABLE_TASKLISTS);
    options.insert(Options::ENABLE_FOOTNOTES);
    options.insert(Options::ENABLE_HEADING_ATTRIBUTES);

    // Escape raw HTML in Markdown sources rather than emitting it verbatim.
    // Markdown authors still get full GFM formatting, while untrusted raw tags
    // render harmlessly as literal text.
    let parser = Parser::new_ext(markdown, options).map(|event| match event {
        Event::Html(raw) | Event::InlineHtml(raw) => Event::Text(raw),
        other => other,
    });

    let mut body = String::with_capacity(markdown.len() + 256);
    html::push_html(&mut body, parser);

    let session_badge = context_badge("Session", meta.session_title, meta.session_id);
    let room_badge = context_badge("Room", meta.room_title, meta.room_id);

    format!(
        r#"<!doctype html>
<html lang="en">
  <head>
    <meta charset="utf-8">
    <meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
    <meta name="color-scheme" content="light dark">
    <title>{title} · Leash Artifact</title>
    <style>
      :root {{
        color-scheme: light dark;
        --bg: #ffffff;
        --surface: #f6f8fa;
        --surface-2: #eef2f6;
        --text: #111827;
        --muted: #4b5563;
        --border: #d0d7de;
        --accent: #be123c;
        --link: #0969da;
        --code-bg: #f3f4f6;
        --blockquote: #d0d7de;
      }}
      @media (prefers-color-scheme: dark) {{
        :root {{
          --bg: #0d1117;
          --surface: #161b22;
          --surface-2: #1f2630;
          --text: #e6edf3;
          --muted: #8b949e;
          --border: #30363d;
          --accent: #fb7185;
          --link: #58a6ff;
          --code-bg: #161b22;
          --blockquote: #3b434b;
        }}
      }}
      *, *::before, *::after {{ box-sizing: border-box; }}
      html {{ -webkit-text-size-adjust: 100%; }}
      body {{
        margin: 0;
        background: var(--bg);
        color: var(--text);
        font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, Inter, Helvetica, Arial, sans-serif;
        font-size: 16px;
        line-height: 1.65;
        padding: max(16px, env(safe-area-inset-top)) max(16px, env(safe-area-inset-right)) max(40px, env(safe-area-inset-bottom)) max(16px, env(safe-area-inset-left));
      }}
      .page {{
        max-width: 780px;
        margin: 0 auto;
      }}
      .artifact-meta {{
        border: 1px solid var(--border);
        background: var(--surface);
        border-radius: 12px;
        padding: 12px 14px;
        margin-bottom: 24px;
      }}
      .artifact-title {{
        margin: 0 0 8px 0;
        font-size: 1.125rem;
        line-height: 1.35;
        font-weight: 650;
        word-break: break-word;
      }}
      .meta-row {{
        display: flex;
        flex-wrap: wrap;
        gap: 6px 8px;
        align-items: center;
        font-size: 0.8rem;
        color: var(--muted);
      }}
      .meta-chip {{
        display: inline-flex;
        align-items: center;
        padding: 2px 8px;
        border-radius: 999px;
        background: var(--surface-2);
        border: 1px solid var(--border);
        max-width: 100%;
        overflow: hidden;
        text-overflow: ellipsis;
        white-space: nowrap;
      }}
      .meta-agent {{
        color: var(--accent);
        font-weight: 600;
      }}
      .meta-mono {{
        font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
      }}
      article {{
        overflow-wrap: break-word;
        word-wrap: break-word;
      }}
      article h1, article h2, article h3, article h4 {{
        line-height: 1.3;
        margin-top: 1.6em;
        margin-bottom: 0.6em;
        font-weight: 650;
      }}
      article h1 {{ font-size: 1.65rem; border-bottom: 1px solid var(--border); padding-bottom: 0.3em; }}
      article h2 {{ font-size: 1.35rem; border-bottom: 1px solid var(--border); padding-bottom: 0.25em; }}
      article h3 {{ font-size: 1.15rem; }}
      article p, article ul, article ol, article blockquote, article pre, article table {{
        margin-top: 0;
        margin-bottom: 1rem;
      }}
      article ul, article ol {{ padding-left: 1.5rem; }}
      article li + li {{ margin-top: 0.25rem; }}
      article a {{ color: var(--link); text-decoration: underline; text-underline-offset: 2px; }}
      article blockquote {{
        margin-left: 0;
        margin-right: 0;
        padding: 0.25rem 1rem;
        border-left: 4px solid var(--blockquote);
        color: var(--muted);
      }}
      article code {{
        font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
        font-size: 0.875em;
        background: var(--code-bg);
        padding: 0.15em 0.35em;
        border-radius: 5px;
      }}
      article pre {{
        background: var(--code-bg);
        border: 1px solid var(--border);
        border-radius: 10px;
        padding: 12px 14px;
        overflow-x: auto;
        -webkit-overflow-scrolling: touch;
      }}
      article pre code {{
        background: transparent;
        padding: 0;
        font-size: 0.85rem;
        line-height: 1.5;
      }}
      article table {{
        display: block;
        width: 100%;
        overflow-x: auto;
        -webkit-overflow-scrolling: touch;
        border-collapse: collapse;
        font-size: 0.9rem;
      }}
      article th, article td {{
        border: 1px solid var(--border);
        padding: 8px 10px;
        text-align: left;
        vertical-align: top;
      }}
      article th {{
        background: var(--surface);
        font-weight: 600;
      }}
      article hr {{
        border: 0;
        border-top: 1px solid var(--border);
        margin: 1.5rem 0;
      }}
      article img {{
        max-width: 100%;
        height: auto;
        border-radius: 8px;
      }}
      article input[type="checkbox"] {{
        margin-right: 0.45rem;
      }}
    </style>
  </head>
  <body>
    <div class="page">
      <header class="artifact-meta">
        <p class="artifact-title">{title}</p>
        <div class="meta-row">
          <span class="meta-chip meta-agent">{agent}</span>
          <span class="meta-chip">Markdown</span>
          {session_badge}
          {room_badge}
          <span class="meta-chip meta-mono">{created_at}</span>
        </div>
      </header>
      <article>{body}</article>
    </div>
  </body>
</html>
"#,
        title = escape_html(meta.title),
        agent = escape_html(meta.agent),
        session_badge = session_badge,
        room_badge = room_badge,
        created_at = escape_html(meta.created_at),
        body = body,
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    fn meta<'a>() -> MarkdownMeta<'a> {
        MarkdownMeta {
            title: "Test <Report>",
            agent: "antigravity",
            session_title: Some("Session & Review"),
            session_id: Some("conv-123"),
            room_title: Some("Room \"A\""),
            room_id: Some("room-9"),
            created_at: "2026-11-27T17:00:00Z",
        }
    }

    #[test]
    fn renders_gfm_features_and_escapes_raw_html() {
        let md = "# Heading\n\n| A | B |\n| - | - |\n| 1 | 2 |\n\n- [x] Done\n\n<script>alert(1)</script>\n\n~~gone~~\n";
        let html = render_markdown_document(md, &meta());
        assert!(html.contains("<h1>Heading</h1>"));
        assert!(html.contains("<table>"));
        assert!(html.contains("type=\"checkbox\""));
        assert!(html.contains("<del>gone</del>"));
        assert!(html.contains("Leash Artifact"));
        assert!(html.contains("Test &lt;Report&gt;"));
        assert!(html.contains("Session: Session &amp; Review"));
        assert!(html.contains("Room: Room &quot;A&quot;"));
        assert!(html.contains("conv-123"));
        assert!(html.contains("room-9"));
        assert!(html.contains("antigravity"));
        assert!(!html.contains("<script>alert(1)</script>"));
        assert!(html.contains("&lt;script&gt;alert(1)&lt;/script&gt;"));
    }

    #[test]
    fn renders_inline_html_escaped_and_escapes_chip_attributes() {
        let html = render_markdown_document("Hello <img src=x onerror=alert(1)>", &meta());
        assert!(!html.contains("<img src=x"));
        assert!(html.contains("&lt;img src=x onerror=alert(1)&gt;"));

        let no_context = MarkdownMeta {
            title: "T",
            agent: "a",
            session_title: None,
            session_id: None,
            room_title: None,
            room_id: None,
            created_at: "0",
        };
        let html = render_markdown_document("body", &no_context);
        assert!(!html.contains("Session:"));
        assert!(!html.contains("Room:"));
    }
}
