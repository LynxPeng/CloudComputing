ARG BASE_IMAGE=pytorch/pytorch:2.10.0-cuda13.0-cudnn9-runtime
FROM ${BASE_IMAGE}
ARG INSTALL_CPU_TORCH=false
ENV PYTHONUNBUFFERED=1 PYTHONDONTWRITEBYTECODE=1 \
    HF_HUB_OFFLINE=1 TRANSFORMERS_OFFLINE=1 HF_HOME=/tmp/traincloud-hf \
    OMP_NUM_THREADS=2 TOKENIZERS_PARALLELISM=false LOGNAME=traincloud HOME=/tmp \
    TORCHINDUCTOR_CACHE_DIR=/tmp/torchinductor
WORKDIR /app
COPY requirements-model-prep.txt requirements-training.txt .
RUN --mount=type=cache,target=/root/.cache/pip \
    python -m venv --without-pip --system-site-packages /opt/traincloud && \
    if [ "$INSTALL_CPU_TORCH" = true ]; then \
      /opt/traincloud/bin/python -m pip install 'torch==2.10.0+cpu' --index-url https://download.pytorch.org/whl/cpu; \
    fi && /opt/traincloud/bin/python -m pip install -r requirements-training.txt
ENV PATH=/opt/traincloud/bin:$PATH
COPY traincloud /app/traincloud
USER 10001:10001
ENTRYPOINT ["python", "-m", "traincloud.worker"]
