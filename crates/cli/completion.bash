# bash completion for sentinel
# Install with:
#   sentinel completion bash > ~/.local/share/bash-completion/completions/sentinel
# or load it in the current shell with:
#   source <(sentinel completion bash)
_sentinel_complete() {
    local cur="${COMP_WORDS[COMP_CWORD]}"
    local cmd="${COMP_WORDS[1]}"
    COMPREPLY=()

    if ((COMP_CWORD == 1)); then
        COMPREPLY=($(compgen -W "start stop restart status reload watch unwatch list check comments draft tickets routines repos agents mux remotes diff skill completion hook --host --token --sentinel-home" -- "$cur"))
        return
    fi

    case "$cmd" in
        watch) COMPREPLY=($(compgen -W "--agent --session --cwd --include-existing" -- "$cur")) ;;
        draft) COMPREPLY=($(compgen -W "--summary --change --reply" -- "$cur")) ;;
        tickets) COMPREPLY=($(compgen -W "check dismiss --json" -- "$cur")) ;;
        routines) COMPREPLY=($(compgen -W "check run --json" -- "$cur")) ;;
        skill) COMPREPLY=($(compgen -W "show install" -- "$cur")) ;;
        hook) COMPREPLY=($(compgen -W "idle busy exit --session" -- "$cur")) ;;
        diff) COMPREPLY=($(compgen -W "--scope --json" -- "$cur") $(compgen -d -- "$cur")) ;;
        completion) COMPREPLY=($(compgen -W "bash" -- "$cur")) ;;
        status | list | comments | repos | agents | mux | remotes) COMPREPLY=($(compgen -W "--json" -- "$cur")) ;;
    esac
}

complete -F _sentinel_complete sentinel
