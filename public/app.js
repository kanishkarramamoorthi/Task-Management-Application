const state = {
  token: localStorage.getItem("taskflow_token"),
  user: JSON.parse(localStorage.getItem("taskflow_user") || "null"),
  tasks: [],
  authMode: "login",
  stream: null
};

const authView = document.querySelector("#authView");
const dashboard = document.querySelector("#dashboard");
const authForm = document.querySelector("#authForm");
const taskForm = document.querySelector("#taskForm");
const taskList = document.querySelector("#taskList");
const summaryGrid = document.querySelector("#summaryGrid");
const searchInput = document.querySelector("#searchInput");
const statusFilter = document.querySelector("#statusFilter");

async function api(path, options = {}) {
  const response = await fetch(path, {
    ...options,
    headers: {
      "Content-Type": "application/json",
      ...(state.token ? { Authorization: `Bearer ${state.token}` } : {}),
      ...(options.headers || {})
    }
  });
  const data = await response.json();
  if (!response.ok) throw new Error(data.error || "Request failed");
  return data;
}

function setMessage(selector, message, type = "error") {
  const node = document.querySelector(selector);
  node.textContent = message;
  node.className = `message ${type}`;
}

function persistSession(token, user) {
  state.token = token;
  state.user = user;
  localStorage.setItem("taskflow_token", token);
  localStorage.setItem("taskflow_user", JSON.stringify(user));
}

function clearSession() {
  state.token = null;
  state.user = null;
  state.tasks = [];
  localStorage.removeItem("taskflow_token");
  localStorage.removeItem("taskflow_user");
  if (state.stream) state.stream.close();
}

function toggleViews() {
  const signedIn = Boolean(state.token && state.user);
  authView.classList.toggle("hidden", signedIn);
  dashboard.classList.toggle("hidden", !signedIn);
  if (signedIn) {
    document.querySelector("#currentUser").textContent = state.user.name;
  }
}

function renderAuthMode() {
  const isLogin = state.authMode === "login";
  document.querySelector("#authModeLabel").textContent = isLogin ? "Welcome back" : "Get started";
  document.querySelector("#authTitle").textContent = isLogin ? "Sign in" : "Create account";
  document.querySelector("#authSubmit").textContent = isLogin ? "Sign in" : "Create account";
  document.querySelector("#toggleAuth").textContent = isLogin ? "Need an account? Create one" : "Already have an account? Sign in";
  document.querySelector("#nameField").classList.toggle("hidden", isLogin);
}

function statusLabel(status) {
  return {
    todo: "To do",
    "in-progress": "In progress",
    done: "Done"
  }[status];
}

function renderSummary() {
  const counts = {
    total: state.tasks.length,
    todo: state.tasks.filter(task => task.status === "todo").length,
    "in-progress": state.tasks.filter(task => task.status === "in-progress").length,
    done: state.tasks.filter(task => task.status === "done").length
  };

  summaryGrid.innerHTML = [
    ["Total", counts.total],
    ["To do", counts.todo],
    ["In progress", counts["in-progress"]],
    ["Done", counts.done]
  ].map(([label, count]) => `
    <article class="summary-card">
      <span>${label}</span>
      <strong>${count}</strong>
    </article>
  `).join("");
}

function renderTasks() {
  const search = searchInput.value.trim().toLowerCase();
  const selectedStatus = statusFilter.value;
  const tasks = state.tasks.filter(task => {
    const matchesSearch = `${task.title} ${task.description}`.toLowerCase().includes(search);
    const matchesStatus = selectedStatus === "all" || task.status === selectedStatus;
    return matchesSearch && matchesStatus;
  });

  renderSummary();
  if (!tasks.length) {
    taskList.innerHTML = `<div class="empty-state">No tasks match this view.</div>`;
    return;
  }

  taskList.innerHTML = tasks.map(task => `
    <article class="task-card" data-id="${task.id}">
      <div class="task-card-header">
        <div>
          <h3>${escapeHtml(task.title)}</h3>
          <p>${escapeHtml(task.description || "No description")}</p>
        </div>
        <span class="priority ${task.priority}">${task.priority}</span>
      </div>
      <div class="task-meta">
        <span>${statusLabel(task.status)}</span>
        <span>${task.dueDate ? `Due ${task.dueDate}` : "No due date"}</span>
      </div>
      <div class="task-actions">
        <button class="secondary-btn" data-action="edit">Edit</button>
        <button class="danger-btn" data-action="delete">Delete</button>
      </div>
    </article>
  `).join("");
}

function escapeHtml(value) {
  return String(value)
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#039;");
}

function resetTaskForm() {
  taskForm.reset();
  taskForm.elements.id.value = "";
  document.querySelector("#formTitle").textContent = "Create task";
  document.querySelector("#taskSubmit").textContent = "Create task";
  document.querySelector("#cancelEdit").classList.add("hidden");
  setMessage("#taskMessage", "", "success");
}

async function loadTasks() {
  const data = await api("/api/tasks");
  state.tasks = data.tasks;
  renderTasks();
}

function connectStream() {
  if (state.stream) state.stream.close();
  state.stream = new EventSource(`/api/tasks/stream?token=${encodeURIComponent(state.token)}`);
  state.stream.addEventListener("tasks", event => {
    const update = JSON.parse(event.data);
    if (update.action === "created" && !state.tasks.some(task => task.id === update.task.id)) state.tasks = [update.task, ...state.tasks];
    if (update.action === "updated") state.tasks = state.tasks.map(task => task.id === update.task.id ? update.task : task);
    if (update.action === "deleted") state.tasks = state.tasks.filter(task => task.id !== update.taskId);
    renderTasks();
  });
}

authForm.addEventListener("submit", async event => {
  event.preventDefault();
  const form = new FormData(authForm);
  const payload = Object.fromEntries(form.entries());
  const path = state.authMode === "login" ? "/api/auth/login" : "/api/auth/register";

  try {
    const data = await api(path, { method: "POST", body: JSON.stringify(payload) });
    persistSession(data.token, data.user);
    authForm.reset();
    toggleViews();
    await loadTasks();
    connectStream();
  } catch (error) {
    setMessage("#authMessage", error.message);
  }
});

document.querySelector("#toggleAuth").addEventListener("click", () => {
  state.authMode = state.authMode === "login" ? "register" : "login";
  authForm.reset();
  setMessage("#authMessage", "", "success");
  renderAuthMode();
});

document.querySelector("#logoutBtn").addEventListener("click", () => {
  clearSession();
  toggleViews();
  renderAuthMode();
});

taskForm.addEventListener("submit", async event => {
  event.preventDefault();
  const payload = Object.fromEntries(new FormData(taskForm).entries());
  const editing = Boolean(payload.id);
  const path = editing ? `/api/tasks/${payload.id}` : "/api/tasks";
  const method = editing ? "PUT" : "POST";
  delete payload.id;

  try {
    const data = await api(path, { method, body: JSON.stringify(payload) });
    if (editing) {
      state.tasks = state.tasks.map(task => task.id === data.task.id ? data.task : task);
    } else {
      state.tasks = [data.task, ...state.tasks];
    }
    resetTaskForm();
    renderTasks();
    setMessage("#taskMessage", editing ? "Task updated." : "Task created.", "success");
  } catch (error) {
    setMessage("#taskMessage", error.message);
  }
});

taskList.addEventListener("click", async event => {
  const button = event.target.closest("button");
  const card = event.target.closest(".task-card");
  if (!button || !card) return;

  const task = state.tasks.find(item => item.id === card.dataset.id);
  if (!task) return;

  if (button.dataset.action === "edit") {
    taskForm.elements.id.value = task.id;
    taskForm.elements.title.value = task.title;
    taskForm.elements.description.value = task.description;
    taskForm.elements.status.value = task.status;
    taskForm.elements.priority.value = task.priority;
    taskForm.elements.dueDate.value = task.dueDate;
    document.querySelector("#formTitle").textContent = "Update task";
    document.querySelector("#taskSubmit").textContent = "Save changes";
    document.querySelector("#cancelEdit").classList.remove("hidden");
    taskForm.scrollIntoView({ behavior: "smooth", block: "start" });
    return;
  }

  if (button.dataset.action === "delete") {
    await api(`/api/tasks/${task.id}`, { method: "DELETE" });
    state.tasks = state.tasks.filter(item => item.id !== task.id);
    renderTasks();
  }
});

document.querySelector("#cancelEdit").addEventListener("click", resetTaskForm);
searchInput.addEventListener("input", renderTasks);
statusFilter.addEventListener("change", renderTasks);

renderAuthMode();
toggleViews();
if (state.token && state.user) {
  loadTasks().then(connectStream).catch(() => {
    clearSession();
    toggleViews();
  });
}
