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
 * pin_digest --scheme file/1 <file>...: the whole-file digest of each file, whatever it is (pin.h's phd_pin_fd_digest_file, the
 * digest every record held before the schemes), printed as `<sha256> file/1 <path>`. A stored `file/1` entry of an ELF file is
 * compared with this one (store spec 3.8), and migrated to the installed file's elf-load/1 digest when they agree.
 * Exit 0; 1 when a file cannot be opened, is not a regular file, or says ELF and cannot be walked (named on stderr,
 * after the lines of the files before it); 2 usage.
 */
#include <fcntl.h>
#include <stdio.h>
#include <string.h>
#include <sys/stat.h>
#include <unistd.h>

#include <plugin-db/pin.h>

int main(int argc, char **argv)
{
    int first = 1;
    int whole = 0;
    if (argc >= 3 && strcmp(argv[1], "--scheme") == 0) {
        if (strcmp(argv[2], PHD_PIN_FILE_SCHEME_FILE) != 0) {
            fputs("pin_digest: --scheme takes file/1 (the default digest is each file's own scheme)\n", stderr);
            return 2;
        }
        whole = 1;
        first = 3;
    }
    if (argc <= first) {
        fputs("usage: pin_digest [--scheme file/1] <file>...\n", stderr);
        return 2;
    }
    for (int i = first; i < argc; i++) {
        char hex[PHD_SHA256_HEX_LEN + 1];
        struct stat st;
        const char *scheme;
        int fd = open(argv[i], O_RDONLY | O_CLOEXEC);
        if (fd < 0) {
            fprintf(stderr, "pin_digest: %s: cannot be opened\n", argv[i]);
            return 1;
        }
        scheme = fstat(fd, &st) == 0 && S_ISREG(st.st_mode) ? (whole ? PHD_PIN_FILE_SCHEME_FILE : phd_pin_fd_scheme(fd)) : NULL;
        if (!scheme || (whole ? phd_pin_fd_digest_file(fd, hex) : phd_pin_fd_digest(fd, hex)) != 0) {
            close(fd);
            fprintf(stderr, "pin_digest: %s: no digest (not a regular file, unreadable, or an ELF file that cannot be walked)\n", argv[i]);
            return 1;
        }
        close(fd);
        printf("%s %s %s\n", hex, scheme, argv[i]);
    }
    return fflush(stdout) == 0 ? 0 : 1;
}
