# Contributing to Hearth

Thank you for your interest in Hearth. Contributions that improve reliability,
security, documentation, portability, and developer experience are welcome.

## Before you start

- Check existing issues and pull requests before starting substantial work.
- For significant changes, open an issue first so the approach can be discussed.
- Keep changes focused and explain the problem they solve.
- Do not include credentials, private keys, personal data, or machine-specific
  configuration in commits.

## Development

Hearth is a multi-implementation project. The protocol is shared by the Node.js
and Android servers and client SDKs. Changes to wire behaviour must keep these
implementations compatible.

From the repository root:

```bash
npm ci
npm run build
npm run typecheck
npm test
```

Android JVM unit tests:

```bash
cd android
./gradlew :app:testDebugUnitTest
```

Run the Android cross-implementation check where the required Android SDK and
JDK are available:

```bash
npm run test:android
```

## Pull requests

Please include:

- A clear description of the change and its motivation.
- Tests covering changed behaviour.
- Protocol/documentation updates where relevant.
- Notes about platform-specific limitations or checks you could not run.

Avoid unrelated formatting or refactoring in feature and bug-fix pull requests.

## Licensing

By intentionally submitting a contribution for inclusion, you agree that it
will be licensed under the Apache License, Version 2.0, unless you clearly
state otherwise in writing before submission. You retain copyright in your
contributions. Please do not submit code unless you have the right to license
it under these terms.

See [LICENSE](LICENSE) and [NOTICE](NOTICE).
