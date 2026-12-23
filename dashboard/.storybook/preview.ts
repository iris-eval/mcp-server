/*
 * Storybook global preview — mounts v2.A tokens + dark theme by default.
 *
 * The dashboard's design language lives in src/styles/tokens.css. Stories
 * import it so every rendered primitive gets the exact same visual
 * treatment as the live product.
 */
import type { Preview } from '@storybook/react-vite';
import '../src/styles/tokens.css';

const preview: Preview = {
  // The starting values of the toolbar globals. Storybook reads the background
  // list from parameters.backgrounds.options and the chosen one from the
  // backgrounds global; it does not read `values` or `default`. Storybook 11
  // seeds a toolbar global from initialGlobals only (not from a globalTypes
  // `defaultValue`).
  initialGlobals: {
    theme: 'dark',
    backgrounds: { value: 'dark' },
  },
  parameters: {
    backgrounds: {
      options: {
        dark: { name: 'dark', value: '#050508' },   // --bg-base
        raised: { name: 'raised', value: '#08080e' }, // --bg-raised
        surface: { name: 'surface', value: '#0d0d15' },
      },
    },
    layout: 'padded',
    controls: {
      matchers: {
        color: /(background|color)$/i,
        date: /Date$/,
      },
    },
  },
  globalTypes: {
    theme: {
      name: 'Theme',
      description: 'Brand theme',
      toolbar: {
        icon: 'circlehollow',
        items: ['dark', 'light'],
      },
    },
  },
  decorators: [
    (Story, context) => {
      const theme = context.globals.theme ?? 'dark';
      document.documentElement.setAttribute('data-theme', theme);
      return Story();
    },
  ],
};

export default preview;
