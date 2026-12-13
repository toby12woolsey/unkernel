# SPDX-License-Identifier: GPL-2.0-or-later
# Copyright (C) 2026 Pooya Parsa <pooya@pi0.io>
# Save each command before a reboot or a closed tab ends the console shell.

[ -n "${BASH_VERSION-}" ] || return 0
case ${PROMPT_COMMAND-} in
*'history -a'*) ;;
*) PROMPT_COMMAND="history -a${PROMPT_COMMAND:+; $PROMPT_COMMAND}" ;;
esac
