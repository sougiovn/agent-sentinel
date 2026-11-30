//! Publishes the daemon's HTTP/WS routes to `packages/ui-kit/src/daemon/generated/routes.ts`, so the
//! ui-kit client can be checked against them. Regenerate with
//! `UPDATE_BINDINGS=1 cargo test -p sentinel-daemon --test routes`.

use std::path::Path;

const SERVER_RS: &str = include_str!("../src/server.rs");
const METHODS: &[&str] = &["get", "post", "put", "patch", "delete"];

/// Extracts `(METHOD, path)` from every `.route("<path>", <handlers>)` call in the router. Handlers
/// are method-router chains such as `get(a).post(b)`, `axum::routing::delete(c)` or
/// `post(d).layer(..)`, so a method counts when its name is followed by `(` and preceded by
/// `.`, `:`, `(` or whitespace.
fn parse_routes(src: &str) -> Vec<(String, String)> {
    let mut routes = Vec::new();
    let mut rest = src;
    while let Some(pos) = rest.find(".route(") {
        let call = &rest[pos + ".route(".len()..];
        let mut depth = 1;
        let mut in_str = false;
        let mut end = 0;
        for (i, c) in call.char_indices() {
            match c {
                '"' => in_str = !in_str,
                '(' if !in_str => depth += 1,
                ')' if !in_str => {
                    depth -= 1;
                    if depth == 0 {
                        end = i;
                        break;
                    }
                }
                _ => {}
            }
        }
        let args = &call[..end];
        rest = &call[end..];

        let Some(q1) = args.find('"') else { continue };
        let Some(q2) = args[q1 + 1..].find('"') else { continue };
        let path = &args[q1 + 1..q1 + 1 + q2];
        let handlers = &args[q1 + 2 + q2..];

        for m in METHODS {
            let needle = format!("{m}(");
            let mut search = handlers;
            while let Some(i) = search.find(&needle) {
                let before = search[..i].chars().last();
                if matches!(before, Some('.') | Some(':') | Some('(') | Some(' ') | Some('\n') | Some(',')) {
                    routes.push((m.to_uppercase(), path.to_string()));
                    break;
                }
                search = &search[i + needle.len()..];
            }
        }
    }
    routes.sort();
    routes.dedup();
    routes
}

fn render(routes: &[(String, String)]) -> String {
    let mut out = String::from(
        "// Generated from crates/daemon/src/server.rs. Do not edit.\n// Regenerate: UPDATE_BINDINGS=1 cargo test -p sentinel-daemon --test routes\n\nexport const DAEMON_ROUTES = [\n",
    );
    for (method, path) in routes {
        out.push_str(&format!("  [\"{method}\", \"{path}\"],\n"));
    }
    out.push_str("] as const;\n\nexport type DaemonRoute = (typeof DAEMON_ROUTES)[number];\n");
    out
}

#[test]
fn parses_method_chains() {
    let src = r#"
        .route("/a", get(x).put(y))
        .route(
            "/b/{id}",
            post(z).layer(DefaultBodyLimit::max(25 * 1024 * 1024)),
        )
        .route("/c", axum::routing::delete(w))
    "#;
    assert_eq!(
        parse_routes(src),
        vec![
            ("DELETE".into(), "/c".into()),
            ("GET".into(), "/a".into()),
            ("POST".into(), "/b/{id}".into()),
            ("PUT".into(), "/a".into()),
        ]
    );
}

#[test]
fn ui_kit_route_table_is_current() {
    let routes = parse_routes(SERVER_RS);
    assert!(routes.len() > 50, "parsed only {} routes from server.rs", routes.len());
    let rendered = render(&routes);
    let path = Path::new(env!("CARGO_MANIFEST_DIR"))
        .join("../../packages/ui-kit/src/daemon/generated/routes.ts");

    if std::env::var_os("UPDATE_BINDINGS").is_some() {
        std::fs::create_dir_all(path.parent().unwrap()).unwrap();
        std::fs::write(&path, rendered).unwrap();
        return;
    }
    let current = std::fs::read_to_string(&path).unwrap_or_default();
    assert!(
        current == rendered,
        "packages/ui-kit/src/daemon/generated/routes.ts is out of date. Run: UPDATE_BINDINGS=1 cargo test -p sentinel-daemon --test routes"
    );
}
