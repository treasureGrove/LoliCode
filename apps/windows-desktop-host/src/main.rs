use std::ffi::OsString;

#[cfg(windows)]
mod windows;

const WORKER_FLAG: &str = "--remote-desktop-host-startup";

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Channel {
    Stable,
    Dev,
}

impl Channel {
    fn service_name(self) -> &'static str {
        match self {
            Self::Stable => "LoliCodeRemoteDesktopHost",
            Self::Dev => "LoliCodeRemoteDesktopHostDev",
        }
    }

    fn worker_location(self) -> &'static [&'static str] {
        match self {
            Self::Stable => &["LoliCode", "LoliCode.exe"],
            Self::Dev => &["Programs", "LoliCode Dev", "LoliCode Dev.exe"],
        }
    }
}

#[derive(Debug, PartialEq, Eq)]
struct Config {
    channel: Channel,
    owner_sid: String,
}

impl Config {
    fn parse(args: &[OsString]) -> Option<Self> {
        let [channel_arg, channel, sid_arg, sid] = args else {
            return None;
        };
        if channel_arg != "--channel" || sid_arg != "--owner-sid" {
            return None;
        }
        let channel = match channel.to_str()? {
            "stable" => Channel::Stable,
            "dev" => Channel::Dev,
            _ => return None,
        };
        let owner_sid = sid.to_str()?;
        valid_user_sid(owner_sid).then(|| Self {
            channel,
            owner_sid: owner_sid.to_owned(),
        })
    }
}

fn valid_user_sid(sid: &str) -> bool {
    if sid.len() > 184 || matches!(sid, "S-1-5-18" | "S-1-5-19" | "S-1-5-20") {
        return false;
    }
    let Some(body) = sid.strip_prefix("S-1-") else {
        return false;
    };
    let mut parts = body.split('-');
    let Some(authority) = parts.next() else {
        return false;
    };
    if !authority
        .parse::<u64>()
        .is_ok_and(|n| n <= 0xffff_ffff_ffff && n.to_string() == authority)
    {
        return false;
    }
    let parts = parts.collect::<Vec<_>>();
    (1..=15).contains(&parts.len())
        && parts
            .iter()
            .all(|part| part.parse::<u32>().is_ok_and(|n| n.to_string() == *part))
}

#[cfg(windows)]
fn main() -> std::process::ExitCode {
    let args = std::env::args_os().skip(1).collect::<Vec<_>>();
    let Some(config) = Config::parse(&args) else {
        return std::process::ExitCode::from(2);
    };
    if windows::run(config).is_ok() {
        std::process::ExitCode::SUCCESS
    } else {
        std::process::ExitCode::FAILURE
    }
}

#[cfg(not(windows))]
fn main() -> std::process::ExitCode {
    std::process::ExitCode::FAILURE
}

#[cfg(test)]
mod tests {
    use super::*;

    fn parse(args: &[&str]) -> Option<Config> {
        Config::parse(&args.iter().map(OsString::from).collect::<Vec<_>>())
    }

    #[test]
    fn accepts_only_an_exact_channel_and_ordinary_user_sid() {
        let args = [
            "--channel",
            "dev",
            "--owner-sid",
            "S-1-5-21-123-456-789-1001",
        ];
        let config = parse(&args).unwrap();
        assert_eq!(config.channel, Channel::Dev);
        assert_eq!(config.owner_sid, args[3]);
        assert!(parse(&[args[0], "stable", args[2], "S-1-12-1-1-2-3-4"]).is_some());
        for sid in [
            "S-1-5-18",
            "S-1-5-19",
            "S-1-5-20",
            "S-1-5-01",
            "S-1-5",
            "S-2-5-12",
            "S-1-5-4294967296",
            "S-1-5-12 --exe",
        ] {
            assert!(parse(&[args[0], args[1], args[2], sid]).is_none());
        }
        assert!(parse(&[args[0], "custom", args[2], args[3]]).is_none());
        assert!(parse(&[args[0], args[1], args[2], args[3], "--exe"]).is_none());
    }

    #[test]
    fn fixed_targets_distinguish_stable_and_development() {
        assert_eq!(Channel::Stable.service_name(), "LoliCodeRemoteDesktopHost");
        assert_eq!(Channel::Dev.service_name(), "LoliCodeRemoteDesktopHostDev");
        assert_eq!(
            Channel::Stable.worker_location(),
            &["LoliCode", "LoliCode.exe"]
        );
        assert_eq!(
            Channel::Dev.worker_location(),
            &["Programs", "LoliCode Dev", "LoliCode Dev.exe"]
        );
        assert_eq!(WORKER_FLAG, "--remote-desktop-host-startup");
    }
}
