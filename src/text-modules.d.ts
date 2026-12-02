// Files imported `with { type: "text" }` arrive as their contents.
declare module "*.md" {
  const text: string;
  export default text;
}
