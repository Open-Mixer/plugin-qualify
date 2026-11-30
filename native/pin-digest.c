/* SPDX-License-Identifier: GPL-3.0-or-later */
/* Copyright (C) 2026 Pau Aliagas <linuxnow@gmail.com> */
/*
 * pin_digest <file>...: the digest a pin holds for each file, plugin-db's own (<plugin-db/pin.h>, phd_pin_fd_digest:
 * elf-load/1 of an ELF file, the segments the loader maps; file/1, all its bytes, of every other), one line per file:
 *
 *   <sha256> <scheme> <path>
 *
 * Nothing here hashes a byte: pin.h does, so a record plugin-qualify writes is keyed as the store and plugin-hostd key
 * it (owner rulings 2026-11-28/30: pins are the loaded segments; plugin-qualify never reimplements the hash).
 * Exit 0; 1 when a file cannot be opened, is not a regular file, or says ELF and cannot be walked (named on stderr,
 * after the lines of the files before it); 2 usage.
 */
#include <fcntl.h>
#include <stdio.h>
#include <sys/stat.h>
#include <unistd.h>

#include <plugin-db/pin.h>

int main(int argc, char **argv)
{
    if (argc < 2) {
        fputs("usage: pin_digest <file>...\n", stderr);
        return 2;
    }
    for (int i = 1; i < argc; i++) {
        char hex[PHD_SHA256_HEX_LEN + 1];
        struct stat st;
        const char *scheme;
        int fd = open(argv[i], O_RDONLY | O_CLOEXEC);
        if (fd < 0) {
            fprintf(stderr, "pin_digest: %s: cannot be opened\n", argv[i]);
            return 1;
        }
        scheme = fstat(fd, &st) == 0 && S_ISREG(st.st_mode) ? phd_pin_fd_scheme(fd) : NULL;
        if (!scheme || phd_pin_fd_digest(fd, hex) != 0) {
            close(fd);
            fprintf(stderr, "pin_digest: %s: no digest (not a regular file, unreadable, or an ELF file that cannot be walked)\n", argv[i]);
            return 1;
        }
        close(fd);
        printf("%s %s %s\n", hex, scheme, argv[i]);
    }
    return fflush(stdout) == 0 ? 0 : 1;
}
