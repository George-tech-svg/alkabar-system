/** @type {import('tailwindcss').Config} */
module.exports = {
  content: ["./public/**/*.html"],
  theme: { extend: {} },
  plugins: [],
  safelist: [
    "bg-red-50", "hover:bg-red-100", "bg-yellow-50", "hover:bg-yellow-100",
    "bg-amber-50", "bg-emerald-50", "bg-emerald-100", "bg-red-50",
    "border-red-200", "border-emerald-200", "border-amber-200",
    "text-red-700", "text-emerald-700", "text-emerald-800", "text-emerald-900",
    "text-amber-700", "text-amber-800", "text-amber-900"
  ]
};
