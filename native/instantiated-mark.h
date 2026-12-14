/* SPDX-License-Identifier: GPL-3.0-or-later */
/* Copyright (C) 2026 Pau Aliagas <linuxnow@gmail.com> */
/* The mark the two measurers leave once a plugin is instantiated, for a run the runner ends at its wall clock.
 *
 * The runner (plugin-hostd-probe) writes the `instantiate` step of a CLAP or LV2 run from the child's last line, so a
 * child killed at the deadline leaves a document with no `instantiate` step whether the plugin never finished loading or
 * spun in process() long after it was made (plugin-qualification#245: the hanging fixture, instantiated, read as a slow load).
 * plugin-qualify tells the two apart by this mark: with OMX_PROBE_INSTANTIATED_MARK naming a path (src/qualify-declarations.ts,
 * PROBE_INSTANTIATED_MARK_ENV, the same name), the first plugin instance this process makes creates that empty file. Unset
 * or empty, nothing is written. Once a process: an open() inside a window the interposer counts would be the measurer's,
 * and only the first instance of a process can precede one. A forked child of a process that has marked marks nothing
 * again; one forked before marks on its own first instance.
 *
 * Pre: called right after a plugin instance was created and initialised (CLAP create_plugin + init, LV2 instantiate).
 * Post: the named file exists, or the mark could not be written and the run reads as before (no instantiation seen). */
#ifndef OMX_NATIVE_INSTANTIATED_MARK_H
#define OMX_NATIVE_INSTANTIATED_MARK_H

#include <fcntl.h>
#include <stdlib.h>
#include <unistd.h>

#define PROBE_INSTANTIATED_MARK_ENV "OMX_PROBE_INSTANTIATED_MARK"

static void probe_mark_instantiated(void) {
  static int marked;
  if (marked) return;
  marked = 1;
  const char *path = getenv(PROBE_INSTANTIATED_MARK_ENV);
  if (path == NULL || *path == '\0') return;
  const int fd = open(path, O_WRONLY | O_CREAT | O_CLOEXEC, 0644);
  if (fd >= 0) close(fd);
}

#endif
