/** @type {import('tailwindcss').Config} */
export default {
  content: ['./index.html', './src/**/*.{js,ts,jsx,tsx}'],
  theme: {
    extend: {
      colors: {
        studio: {
          bg: '#090D16',
          panel: '#111827',
          card: '#182133',
          border: '#243047',
          accent: '#38BDF8',
          accentHover: '#0EA5E9',
        },
      },
    },
  },
  plugins: [],
};
