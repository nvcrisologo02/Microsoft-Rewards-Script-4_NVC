#!/usr/bin/env bash
set -euo pipefail

_SKIP_SLEEP_OVERRIDE="${SKIP_RANDOM_SLEEP:-}"

# Restore container environment (ACCOUNT_*, CONFIG_*, etc.) lost when cron spawns this job
if [ -f /etc/container_env ]; then
    # shellcheck source=/dev/null
    . /etc/container_env
fi

# Re-apply the caller's override so sourcing /etc/container_env can't reset it.
[ -n "$_SKIP_SLEEP_OVERRIDE" ] && SKIP_RANDOM_SLEEP="$_SKIP_SLEEP_OVERRIDE"
unset _SKIP_SLEEP_OVERRIDE

export PLAYWRIGHT_BROWSERS_PATH=0
export TZ="${TZ:-UTC}"

cd /usr/src/microsoft-rewards-script

# ── Optional per-day-type scheduling ──────────────────────────────────────────
# When invoked by cron (SCHEDULED_TRIGGER=1) and RUN_WEEKDAY_HOUR / RUN_WEEKEND_HOUR
# are set, only proceed at an hour matching the current day type. This lets a
# single CRON_SCHEDULE such as "0 7,10 * * *" run at 07h on weekdays and 10h at
# weekends. Manual / RUN_ON_START invocations (no SCHEDULED_TRIGGER) are unaffected.
#
# Both variables accept a comma-separated list ("07" or "07,18"), so a day can
# have more than one pass. That matters: offers like WW_Bing_MonthlyFeaturedTopic_*
# and WW_Rewards_locked_level2_* are published to /earn well after the morning
# run, and a single early pass leaves them unclaimed for the rest of the day.
hour_is_wanted() {
    local now="$1" list="$2" want
    local IFS=','
    for want in $list; do
        want="${want//[[:space:]]/}"
        # Ignore blanks and junk instead of letting arithmetic blow up.
        [[ "$want" =~ ^[0-9]{1,2}$ ]] || continue
        # Compare numerically so "7" and "07" both match date's zero-padded %H.
        if [ "$((10#$now))" -eq "$((10#$want))" ]; then
            return 0
        fi
    done
    return 1
}

if [ "${SCHEDULED_TRIGGER:-}" = "1" ]; then
    _dow=$(date +%u)   # 1=Mon … 6=Sat 7=Sun
    _hour=$(date +%H)
    if [ "$_dow" -ge 6 ]; then _want="${RUN_WEEKEND_HOUR:-}"; else _want="${RUN_WEEKDAY_HOUR:-}"; fi
    if [ -n "${_want}" ] && ! hour_is_wanted "$_hour" "$_want"; then
        echo "[$(date)] [run_daily.sh] Skipping cron trigger at ${_hour}h — this day runs at ${_want}h."
        exit 0
    fi
fi

LOCKFILE=/tmp/run_daily.lock

is_positive_integer() {
    [[ "$1" =~ ^[1-9][0-9]*$ ]]
}

is_nonnegative_integer() {
    [[ "$1" =~ ^[0-9]+$ ]]
}

is_run_daily_process() {
    local pid="$1"
    [ -r "/proc/$pid/cmdline" ] || return 1
    tr '\0' ' ' < "/proc/$pid/cmdline" | grep -q 'scripts/docker/run_daily\.sh'
}

self_heal_lockfile() {
    # If lockfile exists but is empty → remove it
    if [ -f "$LOCKFILE" ]; then
        local lock_content
        lock_content=$(<"$LOCKFILE" || echo "")

        if [[ -z "$lock_content" ]]; then
            echo "[$(date)] [run_daily.sh] Found empty lockfile → removing."
            rm -f "$LOCKFILE"
            return
        fi

        # If lockfile contains non-numeric PID → remove it
        if ! [[ "$lock_content" =~ ^[0-9]+$ ]]; then
            echo "[$(date)] [run_daily.sh] Found corrupted lockfile content ('$lock_content') → removing."
            rm -f "$LOCKFILE"
            return
        fi

        # If lockfile contains PID but process is dead → remove it
        if ! kill -0 "$lock_content" 2>/dev/null; then
            echo "[$(date)] [run_daily.sh] Lockfile PID $lock_content is dead → removing stale lock."
            rm -f "$LOCKFILE"
            return
        fi

        if ! is_run_daily_process "$lock_content"; then
            echo "[$(date)] [run_daily.sh] Lockfile PID $lock_content is not run_daily.sh → removing stale lock."
            rm -f "$LOCKFILE"
        fi
    fi
}

acquire_lock() {
    local max_attempts=5
    local attempt=0
    local timeout_hours=${STUCK_PROCESS_TIMEOUT_HOURS:-8}
    local timeout_seconds
    local existing_pid="unknown"

    if ! is_positive_integer "$timeout_hours"; then
        echo "[$(date)] [run_daily.sh] ERROR: STUCK_PROCESS_TIMEOUT_HOURS must be a positive integer." >&2
        return 2
    fi
    timeout_seconds=$((timeout_hours * 3600))

    while [ $attempt -lt $max_attempts ]; do
        attempt=$((attempt + 1))
        # Try to create lock with current PID
        if (set -C; echo "$$" > "$LOCKFILE") 2>/dev/null; then
            echo "[$(date)] [run_daily.sh] Lock acquired successfully (PID: $$)"
            return 0
        fi

        # Lock exists, validate it
        if [ -f "$LOCKFILE" ]; then
            existing_pid=$(<"$LOCKFILE" || echo "")

            echo "[$(date)] [run_daily.sh] Lock file exists with PID: '$existing_pid'"

            # If lockfile content is invalid → delete and retry
            if [[ -z "$existing_pid" || ! "$existing_pid" =~ ^[0-9]+$ ]]; then
                echo "[$(date)] [run_daily.sh] Removing invalid lockfile → retrying..."
                rm -f "$LOCKFILE"
                continue
            fi

            # If process is dead → delete and retry
            if ! kill -0 "$existing_pid" 2>/dev/null; then
                echo "[$(date)] [run_daily.sh] Removing stale lock (dead PID: $existing_pid)"
                rm -f "$LOCKFILE"
                continue
            fi

            if ! is_run_daily_process "$existing_pid"; then
                echo "[$(date)] [run_daily.sh] Removing stale lock owned by unrelated PID $existing_pid"
                rm -f "$LOCKFILE"
                continue
            fi

            # Check process runtime → kill if exceeded timeout
            local process_age
            if process_age=$(ps -o etimes= -p "$existing_pid" 2>/dev/null | tr -d ' '); then
                if [ "$process_age" -gt "$timeout_seconds" ]; then
                    echo "[$(date)] [run_daily.sh] Killing stuck process $existing_pid (${process_age}s > ${timeout_hours}h)"
                    kill -TERM "$existing_pid" 2>/dev/null || true
                    sleep 5
                    kill -KILL "$existing_pid" 2>/dev/null || true
                    rm -f "$LOCKFILE"
                    continue
                fi
            fi
        fi

        echo "[$(date)] [run_daily.sh] Lock held by PID $existing_pid, attempt $attempt/$max_attempts"
        sleep 2
    done

    echo "[$(date)] [run_daily.sh] Could not acquire lock after $max_attempts attempts; exiting."
    return 1
}

release_lock() {
    if [ -f "$LOCKFILE" ]; then
        local lock_pid
        lock_pid=$(<"$LOCKFILE")
        if [ "$lock_pid" = "$$" ]; then
            rm -f "$LOCKFILE"
            echo "[$(date)] [run_daily.sh] Lock released (PID: $$)"
        fi
    fi
}

# Always release the lock on exit, including interrupt/termination paths.
trap release_lock EXIT
trap 'exit 130' INT
trap 'exit 143' TERM

echo "[$(date)] [run_daily.sh] Current process PID: $$"

# Self-heal any broken or empty locks before proceeding
self_heal_lockfile

if acquire_lock; then
    :
else
    lock_status=$?
    [ "$lock_status" -eq 2 ] && exit 1
    exit 0
fi

# Random sleep between MIN and MAX to spread execution
MINWAIT=${MIN_SLEEP_MINUTES:-5}
MAXWAIT=${MAX_SLEEP_MINUTES:-50}

if ! is_nonnegative_integer "$MINWAIT" || ! is_nonnegative_integer "$MAXWAIT"; then
    echo "[$(date)] [run_daily.sh] ERROR: MIN_SLEEP_MINUTES and MAX_SLEEP_MINUTES must be non-negative integers." >&2
    exit 1
fi
if [ "$MAXWAIT" -lt "$MINWAIT" ]; then
    echo "[$(date)] [run_daily.sh] ERROR: MAX_SLEEP_MINUTES must be greater than or equal to MIN_SLEEP_MINUTES." >&2
    exit 1
fi

MINWAIT_SEC=$((MINWAIT*60))
MAXWAIT_SEC=$((MAXWAIT*60))

if [ "${SKIP_RANDOM_SLEEP:-false}" != "true" ]; then
    if [ "$MAXWAIT_SEC" -eq "$MINWAIT_SEC" ]; then
        SLEEPTIME=$MINWAIT_SEC
    else
        SLEEPTIME=$((MINWAIT_SEC + RANDOM % (MAXWAIT_SEC - MINWAIT_SEC + 1)))
    fi
    echo "[$(date)] [run_daily.sh] Sleeping for $((SLEEPTIME/60)) minutes ($SLEEPTIME seconds)"
    sleep "$SLEEPTIME"
else
    echo "[$(date)] [run_daily.sh] Skipping random sleep"
fi

# Start the actual script
echo "[$(date)] [run_daily.sh] Starting script..."
run_status=0
if [ "${API_MODE:-false}" = "true" ]; then
    if node scripts/api/trigger.js; then
        echo "[$(date)] [run_daily.sh] Script completed successfully (via API)."
    else
        echo "[$(date)] [run_daily.sh] ERROR: Script failed (via API)!" >&2
        run_status=1
    fi
else
    if npm start; then
        echo "[$(date)] [run_daily.sh] Script completed successfully."
    else
        echo "[$(date)] [run_daily.sh] ERROR: Script failed!" >&2
        run_status=1
    fi
fi

echo "[$(date)] [run_daily.sh] Script finished"
# Lock is released automatically via trap
exit "$run_status"
