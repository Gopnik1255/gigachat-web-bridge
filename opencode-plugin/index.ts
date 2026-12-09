import { Plugin } from '@opencode/plugin';

export default Plugin.define({
  id: 'gigachat-web.session',
  async setup(ctx) {
    await ctx.session.hook('http.request', event => {
      if (event.kind === 'primary') {
        event.request.headers.set('x-gigachat-session-id', event.sessionID);
      }
    }, { providerID: 'gigachat-web' });
  },
});
