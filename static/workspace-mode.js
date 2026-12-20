(() => {
 const performanceButton=document.getElementById("workspace-performance");
 const studioButton=document.getElementById("workspace-studio");
 const apply=mode=>{
  const selected=mode==="performance"?"performance":"studio";
  document.body.dataset.workspace=selected;
  performanceButton.setAttribute("aria-pressed",String(selected==="performance"));
  studioButton.setAttribute("aria-pressed",String(selected==="studio"));
  try{localStorage.setItem("pulse-workspace-mode",selected);}catch{}
 };
 let initial="studio";
 try{initial=localStorage.getItem("pulse-workspace-mode")||initial;}catch{}
 apply(initial);
 performanceButton.onclick=()=>{apply("performance");window.scrollTo(0,0);};
 studioButton.onclick=()=>{apply("studio");window.scrollTo(0,0);window.musicLibrary?.refresh();};
})();
