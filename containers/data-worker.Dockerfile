FROM python:3.11-slim
ENV PYTHONUNBUFFERED=1 PYTHONDONTWRITEBYTECODE=1
WORKDIR /app
COPY requirements-model-prep.txt .
RUN pip install --no-cache-dir -r requirements-model-prep.txt
COPY traincloud /app/traincloud
USER 10001:10001
ENTRYPOINT ["python", "-m", "traincloud.worker"]
