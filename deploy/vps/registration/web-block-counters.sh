#!/bin/sh
# UFW's logging subchains return to the caller, which makes the packet
# decision. Never install a RETURN in a chain that can decide packet fate.
set -eu
PATH=/usr/sbin:/usr/bin:/sbin:/bin
export PATH
action=${1:-check}
case "$action" in
    start|check|remove) ;;
    *) exit 2 ;;
esac
for family in iptables ip6tables; do
    prefix=ufw
    if [ "$family" = ip6tables ]; then prefix=ufw6; fi
    for chain in "$prefix-logging-deny" "$prefix-after-logging-input"; do
        rules=$("$family" -w 5 -S "$chain")
        printf '%s\n' "$rules" | awk '
            $1 == "-N" { next }
            $1 != "-A" || $0 !~ / -j (LOG|RETURN)( |$)/ { exit 1 }
            / -j LOG / { found = 1 }
            END { if (!found) exit 1 }
        ' || { echo "Unexpected UFW logging chain: $chain" >&2; exit 1; }
    done
done
for family in iptables ip6tables; do
    prefix=ufw
    if [ "$family" = ip6tables ]; then prefix=ufw6; fi
    for chain in "$prefix-logging-deny" "$prefix-after-logging-input"; do
        for protocol in tcp udp; do
            set -- -p "$protocol" -m multiport --dports 80,443 -m comment --comment worta-web-count -j RETURN
            if "$family" -w 5 -C "$chain" "$@" 2>/dev/null; then
                if [ "$action" = remove ]; then "$family" -w 5 -D "$chain" "$@"; fi
            elif [ "$action" = start ]; then
                "$family" -w 5 -I "$chain" 1 "$@"
            elif [ "$action" = check ]; then
                exit 1
            fi
        done
        if [ "$action" != remove ]; then
            rules=$("$family" -w 5 -S "$chain")
            printf '%s\n' "$rules" | awk '
                $1 == "-A" { n++ }
                /worta-web-count/ { if (n > 2) exit 1; seen++ }
                END { if (seen != 2) exit 1 }
            '
        fi
    done
done
