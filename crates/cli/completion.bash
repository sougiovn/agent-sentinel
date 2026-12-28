# bash completion for leash
# Install with:
#   leash completion bash > ~/.local/share/bash-completion/completions/leash
# or load it in the current shell with:
#   source <(leash completion bash)
_leash_complete() {
    local cur="${COMP_WORDS[COMP_CWORD]}"
    local cmd="${COMP_WORDS[1]}"
    COMPREPLY=()

    if ((COMP_CWORD == 1)); then
        COMPREPLY=($(compgen -W "start stop restart status reload watch unwatch resume list project artifact check comments draft routines repos agents mux remotes plugin tailscale diff skill completion hook --host --token --leash-home" -- "$cur"))
        return
    fi

    case "$cmd" in
        watch) COMPREPLY=($(compgen -W "--agent --session --cwd --include-existing" -- "$cur")) ;;
        resume) COMPREPLY=($(compgen -W "--session --include-existing" -- "$cur")) ;;
        list) COMPREPLY=($(compgen -W "--json --all --scope" -- "$cur")) ;;
        project) COMPREPLY=($(compgen -W "list create show update attach detach" -- "$cur")) ;;
        artifact) COMPREPLY=($(compgen -W "publish list show delete" -- "$cur")) ;;
        plugin) COMPREPLY=($(compgen -W "list install uninstall --json" -- "$cur")) ;;
        tailscale) COMPREPLY=($(compgen -W "status up down --hostname --auth-key --allow-user --clear-state --json" -- "$cur")) ;;
        draft) COMPREPLY=($(compgen -W "--summary --change --reply" -- "$cur")) ;;
        routines) COMPREPLY=($(compgen -W "check run install dismiss --json" -- "$cur")) ;;
        skill) COMPREPLY=($(compgen -W "show install" -- "$cur")) ;;
        hook) COMPREPLY=($(compgen -W "idle busy exit --session" -- "$cur")) ;;
        diff) COMPREPLY=($(compgen -W "--scope --json" -- "$cur") $(compgen -d -- "$cur")) ;;
        completion) COMPREPLY=($(compgen -W "bash" -- "$cur")) ;;
        status | comments | repos | agents | mux | remotes) COMPREPLY=($(compgen -W "--json" -- "$cur")) ;;
    esac
}

complete -F _leash_complete leash
