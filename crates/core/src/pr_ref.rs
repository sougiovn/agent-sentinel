use anyhow::{Result, bail};
use regex::Regex;
use std::sync::OnceLock;

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PrRef {
    pub host: String,
    pub owner: String,
    pub repo: String,
    pub number: u64,
}

impl PrRef {
    pub fn id(&self) -> String {
        format!("{}/{}/{}#{}", self.host, self.owner, self.repo, self.number)
    }

    pub fn url(&self) -> String {
        format!("https://{}/{}/{}/pull/{}", self.host, self.owner, self.repo, self.number)
    }

    pub fn repo_arg(&self) -> String {
        if self.host == "github.com" {
            format!("{}/{}", self.owner, self.repo)
        } else {
            format!("{}/{}/{}", self.host, self.owner, self.repo)
        }
    }
}

pub fn parse_pr_ref(input: &str, default_host: &str) -> Result<PrRef> {
    static URL_RE: OnceLock<Regex> = OnceLock::new();
    static SHORT_RE: OnceLock<Regex> = OnceLock::new();

    let url_re = URL_RE.get_or_init(|| {
        Regex::new(r"(?i)^https?://([^/]+)/([^/]+)/([^/]+)/pull/(\d+)(?:[/?#].*)?$").unwrap()
    });
    let short_re = SHORT_RE.get_or_init(|| {
        Regex::new(r"^(?:([^/\s]+)/)?([^/\s#]+)/([^/\s#]+)#(\d+)$").unwrap()
    });

    let s = input.trim();
    if let Some(c) = url_re.captures(s) {
        return Ok(PrRef {
            host: c[1].to_ascii_lowercase(),
            owner: c[2].to_string(),
            repo: c[3].to_string(),
            number: c[4].parse()?,
        });
    }
    if let Some(c) = short_re.captures(s) {
        let host = c
            .get(1)
            .map(|m| m.as_str())
            .unwrap_or(default_host)
            .to_ascii_lowercase();
        return Ok(PrRef {
            host,
            owner: c[2].to_string(),
            repo: c[3].to_string(),
            number: c[4].parse()?,
        });
    }
    bail!("Invalid PR reference \"{input}\". Use a PR URL or owner/repo#123.")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_url_and_short_refs() {
        let a = parse_pr_ref("https://GitHub.com/acme/web/pull/42/files?w=1", "github.com").unwrap();
        assert_eq!(a.id(), "github.com/acme/web#42");
        assert_eq!(a.url(), "https://github.com/acme/web/pull/42");

        let b = parse_pr_ref("acme/web#7", "github.com").unwrap();
        assert_eq!(b.id(), "github.com/acme/web#7");

        let c = parse_pr_ref("ghe.corp.io/team/svc#99", "github.com").unwrap();
        assert_eq!(c.repo_arg(), "ghe.corp.io/team/svc");

        assert!(parse_pr_ref("not-a-pr", "github.com").is_err());
    }
}
