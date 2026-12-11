- The app's own connections, such as Bitbucket, Jira, AI providers and updates,
  pick up the latest TLS security fixes (rustls 0.23.46). A custom AI endpoint
  or other server whose certificate chain runs through one of a small set of
  now-distrusted certificate authorities is refused.
