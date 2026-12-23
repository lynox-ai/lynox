# Third-Party Licenses

This file lists the material runtime third-party dependencies included in or used by lynox. It is not exhaustive — for the full installed surface, run `pnpm licenses list --prod` (engine) or `cd packages/web-ui && pnpm licenses list --prod` (web-ui).

## Apache License 2.0

The following dependencies are licensed under the Apache License 2.0.
The full license text is available at: https://www.apache.org/licenses/LICENSE-2.0

- **@huggingface/transformers** - Copyright Hugging Face Inc.
- **dompurify** (dual-licensed MPL-2.0 OR Apache-2.0) - Copyright Dr.-Ing. Mario Heiderich, Cure53
- **google-auth-library** - Copyright Google LLC (used by Google Workspace OAuth integration)
- **@anthropic-ai/vertex-sdk** (optional peer dependency) — Copyright Anthropic. Install only if using the Vertex provider; loaded via dynamic import in `src/core/vertex-oauth.ts`.

## MIT License

The following dependencies are licensed under the MIT License.

- **@anthropic-ai/sdk** - Copyright Anthropic
- **@sentry/node** - Copyright Sentry (used for Bugsink error reporting)
- **@simplewebauthn/browser** - Copyright SimpleWebAuthn (web-ui passkey + login flows)
- **uqr** - Copyright Anthony Fu (QR rendering in `MobileAccess.svelte`)
- **better-sqlite3** - Copyright Joshua Wise
- **zod** - Copyright Colin McDonnell
- **marked** - Copyright Christopher Jeffrey
- **mermaid** - Copyright Knut Sveidqvist
- **shiki** - Copyright Pine Wu
- **nodemailer** - Copyright Andris Reinman (outbound SMTP via the Mail integration)
- **imapflow** - Copyright Andris Reinman (inbound IMAP via the Mail integration)
- **email-reply-parser** - Copyright Will Durand / Daniel Spinks (quoting/reply detection on inbound mail)
- **iconv-lite** - Copyright Alexander Shtuchkin (used for inbound-mail charset conversion)

## MPL 2.0

The following dependency is licensed under the Mozilla Public License 2.0.
The full license text is available at: https://www.mozilla.org/en-US/MPL/2.0/

- **web-push** - Copyright Web Push contributors (used for Push notifications)

## LGPL-3.0-or-later

The following dependency is licensed under the GNU Lesser General Public License v3.0 or later.
The full license text is available at: https://www.gnu.org/licenses/lgpl-3.0.html

- **libvips** - Copyright libvips contributors (https://github.com/libvips/libvips) - Bundled as prebuilt binaries via the `@img/sharp-libvips-{platform}` packages, pulled transitively through `sharp` (image-processing dependency of `@huggingface/transformers`). As required by the LGPL, users have the right to replace the bundled libvips binaries with their own builds; the prebuilt libvips binaries inside `node_modules/@img/sharp-libvips-*` can be swapped for a locally-built libvips by following the sharp installation guide at https://sharp.pixelplumbing.com/install/#custom-libvips.

## Unicode License v3

`src/core/lookalike-letters.ts` holds a filtered subset of the Unicode look-alike data, as carried by ICU 78.2 (Unicode 17.0): the letters that look like one Latin letter a to z. License text: https://www.unicode.org/license.txt

```
UNICODE LICENSE V3

COPYRIGHT AND PERMISSION NOTICE

Copyright © 1991-2026 Unicode, Inc.

NOTICE TO USER: Carefully read the following legal agreement. BY DOWNLOADING, INSTALLING,
COPYING OR OTHERWISE USING DATA FILES, AND/OR SOFTWARE, YOU UNEQUIVOCALLY ACCEPT, AND AGREE TO
BE BOUND BY, ALL OF THE TERMS AND CONDITIONS OF THIS AGREEMENT. IF YOU DO NOT AGREE, DO NOT
DOWNLOAD, INSTALL, COPY, DISTRIBUTE OR USE THE DATA FILES OR SOFTWARE.

Permission is hereby granted, free of charge, to any person obtaining a copy of data files and
any associated documentation (the "Data Files") or software and any associated documentation
(the "Software") to deal in the Data Files or Software without restriction, including without
limitation the rights to use, copy, modify, merge, publish, distribute, and/or sell copies of
the Data Files or Software, and to permit persons to whom the Data Files or Software are
furnished to do so, provided that either (a) this copyright and permission notice appear with
all copies of the Data Files or Software, or (b) this copyright and permission notice appear in
associated Documentation.

THE DATA FILES AND SOFTWARE ARE PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY, FITNESS FOR A
PARTICULAR PURPOSE AND NONINFRINGEMENT OF THIRD PARTY RIGHTS.

IN NO EVENT SHALL THE COPYRIGHT HOLDER OR HOLDERS INCLUDED IN THIS NOTICE BE LIABLE FOR ANY
CLAIM, OR ANY SPECIAL INDIRECT OR CONSEQUENTIAL DAMAGES, OR ANY DAMAGES WHATSOEVER RESULTING
FROM LOSS OF USE, DATA OR PROFITS, WHETHER IN AN ACTION OF CONTRACT, NEGLIGENCE OR OTHER
TORTIOUS ACTION, ARISING OUT OF OR IN CONNECTION WITH THE USE OR PERFORMANCE OF THE DATA FILES
OR SOFTWARE.

Except as contained in this notice, the name of a copyright holder shall not be used in
advertising or otherwise to promote the sale, use or other dealings in these Data Files or
Software without prior written authorization of the copyright holder.
```

## External Tools (Docker only)

- **whisper.cpp** (MIT) - Copyright Georgi Gerganov - Downloaded at Docker build time for voice transcription
