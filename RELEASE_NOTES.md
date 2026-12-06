The master key can be rotated without losing stored credentials

### Fixed

- **Security: the master key can be rotated without losing anything stored.** Stored credentials, API keys, personal access tokens, OAuth, gateway and device tokens, session secret handles and running Apps keep working while the key changes, and an operator job re-encrypts stored values. The API warns at start when the key is shorter than 32 characters. (#13898)
