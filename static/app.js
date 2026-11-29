const dropzone = document.getElementById("dropzone");
const fileInput = document.getElementById("fileInput");
const dropzoneText = document.getElementById("dropzoneText");
const providerSelect = document.getElementById("providerSelect");
const apiKeyGroup = document.getElementById("apiKeyGroup");
const modelGroup = document.getElementById("modelGroup");
const apiKeyInput = document.getElementById("apiKeyInput");
const modelInput = document.getElementById("modelInput");
const submitBtn = document.getElementById("submitBtn");
const translateForm = document.getElementById("translateForm");

const progressSection = document.getElementById("progressSection");
const statusMessage = document.getElementById("statusMessage");
const progressPercent = document.getElementById("progressPercent");
const progressBar = document.getElementById("progressBar");
const errorAlert = document.getElementById("errorAlert");

const resultSection = document.getElementById("resultSection");
const resultSummary = document.getElementById("resultSummary");
const downloadBtn = document.getElementById("downloadBtn");
const originalFrame = document.getElementById("originalFrame");
const translatedFrame = document.getElementById("translatedFrame");

let selectedFile = null;
let pollTimer = null;

function setSelectedFile(file) {
  if (!file) return;
  if (!file.name.toLowerCase().endsWith(".pdf")) {
    showError("Vui lòng chọn file có định dạng .pdf.");
    return;
  }
  hideError();
  selectedFile = file;
  const sizeMB = (file.size / (1024 * 1024)).toFixed(2);
  dropzoneText.innerHTML = `<strong>${escapeHtml(file.name)}</strong> (${sizeMB} MB)`;
  submitBtn.disabled = false;
}

function escapeHtml(str) {
  return str.replace(/[&<>"']/g, (c) => ({
    "&": "&amp;",
    "<": "&lt;",
    ">": "&gt;",
    '"': "&quot;",
    "'": "&#39;",
  }[c]));
}

function showError(msg) {
  errorAlert.textContent = msg;
  errorAlert.classList.remove("hidden");
}

function hideError() {
  errorAlert.classList.add("hidden");
  errorAlert.textContent = "";
}

dropzone.addEventListener("click", () => fileInput.click());
dropzone.addEventListener("keydown", (e) => {
  if (e.key === "Enter" || e.key === " ") {
    e.preventDefault();
    fileInput.click();
  }
});

fileInput.addEventListener("change", (e) => {
  if (e.target.files.length > 0) {
    setSelectedFile(e.target.files[0]);
  }
});

dropzone.addEventListener("dragover", (e) => {
  e.preventDefault();
  dropzone.classList.add("dragover");
});

dropzone.addEventListener("dragleave", () => {
  dropzone.classList.remove("dragover");
});

dropzone.addEventListener("drop", (e) => {
  e.preventDefault();
  dropzone.classList.remove("dragover");
  if (e.dataTransfer.files.length > 0) {
    setSelectedFile(e.dataTransfer.files[0]);
  }
});

providerSelect.addEventListener("change", () => {
  const needsKey = providerSelect.value !== "google";
  apiKeyGroup.classList.toggle("hidden", !needsKey);
  modelGroup.classList.toggle("hidden", !needsKey);
  if (providerSelect.value === "gemini") {
    modelInput.placeholder = "Mặc định: gemini-2.5-flash";
  } else if (providerSelect.value === "openai") {
    modelInput.placeholder = "Mặc định: gpt-4o-mini";
  }
});

translateForm.addEventListener("submit", async (e) => {
  e.preventDefault();
  if (!selectedFile) return;

  if (pollTimer) {
    clearInterval(pollTimer);
    pollTimer = null;
  }

  hideError();
  resultSection.classList.add("hidden");
  progressSection.classList.remove("hidden");
  progressBar.style.width = "5%";
  progressPercent.textContent = "5%";
  statusMessage.textContent = "Đang tải file lên máy chủ...";
  submitBtn.disabled = true;

  const formData = new FormData();
  formData.append("file", selectedFile);
  formData.append("provider", providerSelect.value);
  formData.append("api_key", apiKeyInput.value.trim());
  formData.append("model", modelInput.value.trim());

  try {
    const resp = await fetch("/api/translate", {
      method: "POST",
      body: formData,
    });
    const data = await resp.json();
    if (!resp.ok) {
      throw new Error(data.detail || "Không thể bắt đầu dịch.");
    }
    pollJob(data.job_id);
  } catch (err) {
    progressSection.classList.add("hidden");
    showError(err.message || "Đã xảy ra lỗi.");
    submitBtn.disabled = false;
  }
});

function pollJob(jobId) {
  pollTimer = setInterval(async () => {
    try {
      const resp = await fetch(`/api/jobs/${jobId}`);
      const data = await resp.json();
      if (!resp.ok) {
        throw new Error(data.detail || "Lỗi kiểm tra tiến trình.");
      }

      statusMessage.textContent = data.message || "Đang dịch...";
      if (data.total_pages > 0) {
        const pct = Math.min(99, Math.max(10, Math.round((data.current_page / data.total_pages) * 100)));
        progressBar.style.width = `${pct}%`;
        progressPercent.textContent = `${pct}%`;
      }

      if (data.status === "done") {
        clearInterval(pollTimer);
        pollTimer = null;
        progressBar.style.width = "100%";
        progressPercent.textContent = "100%";
        submitBtn.disabled = false;

        resultSummary.textContent = `Hoàn tất! ${data.total_pages} trang • ${data.translated_segments} đoạn văn bản đã được dịch.`;
        downloadBtn.href = data.download_url;
        originalFrame.src = data.original_url;
        translatedFrame.src = data.preview_url;
        resultSection.classList.remove("hidden");
      } else if (data.status === "error") {
        clearInterval(pollTimer);
        pollTimer = null;
        progressSection.classList.add("hidden");
        showError(data.error || data.message || "Dịch thất bại.");
        submitBtn.disabled = false;
      }
    } catch (err) {
      clearInterval(pollTimer);
      pollTimer = null;
      progressSection.classList.add("hidden");
      showError(err.message || "Mất kết nối máy chủ.");
      submitBtn.disabled = false;
    }
  }, 800);
}
