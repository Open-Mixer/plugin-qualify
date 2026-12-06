// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Pau Aliagas <linuxnow@gmail.com>
/**
 * The `describe` answer of a probe runner stand-in (a shell script named by OMX_PROBE_RUNNER): the sync asks the runner
 * for each CLAP plugin's descriptor (`<runner> describe clap:<path>#<id>`), so a stand-in that only answers `run` would
 * leave every descriptor unwritten. This first line answers it with a scanned descriptor of the asked plugin's id,
 * fixtures/fields/clap-controls.json (plugin-hostd's describe of a recorded field dump) with its id replaced.
 */
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const DESCRIBED = join(dirname(fileURLToPath(import.meta.url)), "..", "fixtures", "fields", "clap-controls.json");

/** The shell line that answers `describe <target>` and exits; any other command goes on to the next line. */
export const DESCRIBE_STAND_IN = `if [ "$1" = describe ]; then id="\${2##*#}"; sed -e "s|org.freemixer.plugin-qualify.fixture.controls|$id|" ${JSON.stringify(DESCRIBED)}; exit 0; fi`;
