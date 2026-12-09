import { getVertical, initAuthPage, onReady } from '/js/auth-page.js';

onReady(async () => {
  const baseUri = `${window.location.origin}/`;
  const currentVertical = getVertical();

  const client = await pingOidc.OidcClient.initializeFromOpenIdConfig(
    window._env_.BXI_OIDC_ISSUER,
    {
      client_id: window._env_.BXI_OIDC_CLIENT_ID,
      redirect_uri: `${baseUri}${currentVertical}/dashboard`,
      scope: window._env_.BXI_OIDC_SCOPES,
    }
  );

  await initAuthPage({
    hasSession: () => client.hasToken(),

    async getUserInfo() {
      try {
        return await client.fetchUserInfo();
      } catch (error) {
        console.error(
          'An error occurred attempting to fetch user info token is likely expired',
          error
        );
        const refreshedToken = await client.refreshToken();
        if (!refreshedToken) return undefined; // Library will redirect to authorization url
        return client.fetchUserInfo();
      }
    },

    login: () => client.authorize(),

    async logout() {
      // We don't need to clear the DV_ST cookie or redirect home, endSession does that for us
      await fetch(`/setVerticalCookie?currentVertical=${currentVertical}`);
      await client.endSession(baseUri);
    },
  });
});
