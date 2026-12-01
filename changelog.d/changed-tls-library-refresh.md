- Refreshed the TLS library behind the app's own connections, such as
  Bitbucket, Jira, AI providers and updates, to rustls 0.23.46 with its
  latest security fixes. A custom AI endpoint or other server whose
  certificate chain runs through one of a small set of now-distrusted
  certificate authorities is refused.
