export function setPageContent(html) {
  const actions = document.querySelector("#toolbar-actions");
  document.querySelector("#page-action-store").append(actions);
  const content = document.querySelector("#content");
  content.innerHTML = html;
  let heading = content.querySelector(".section-header, .flow-heading, .page-heading");
  if (!heading) {
    const title = content.querySelector(".document > h1, .document > .document-title-input");
    if (title) {
      heading = document.createElement("div");
      heading.className = "page-heading";
      title.before(heading);
      heading.append(title);
    }
  }
  if (heading) heading.append(actions);
}
